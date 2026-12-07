import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { buildReleaseReadiness, inspectSharkcraft } from '@shrkcrft/inspector';
import { createSharkcraftServer } from '../server/create-mcp-server.ts';
import { ALL_TOOLS } from '../tools/all-tools.ts';

/**
 * The MCP surface and code loading: which tools exist, which tool modules may
 * reference the code-loading entry points, the pack release checks staying on
 * the CLI, stdio as the only transport, and a refusal carrying its error text.
 */

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'packages/mcp-server/src');
const CLI_MAIN = join(REPO_ROOT, 'packages/cli/src/main.ts');
const MCP_MAIN = join(REPO_ROOT, 'packages/mcp-server/src/main.ts');
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const REMOVED_TOOLS = [
  'get_pack_release_check',
  'preview_pack_tests',
  'get_pack_dev_status',
  'get_reposet_map',
  'get_pack_doctor_release',
] as const;

function write(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

/** Drive a real MCP server through its public `connect()` with an in-process transport. */
async function withServer<T>(
  cwd: string,
  run: (call: (id: number, name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; text: string }>) => Promise<T>,
): Promise<T> {
  const { server } = createSharkcraftServer({ name: 'sec-mcp', version: '0.0.0', cwd, verbose: false });
  const sent: Record<string, unknown>[] = [];
  const transport = {
    onmessage: undefined as undefined | ((message: unknown) => void),
    onclose: undefined as undefined | (() => void),
    onerror: undefined as undefined | ((error: Error) => void),
    async start(): Promise<void> {},
    async send(message: unknown): Promise<void> {
      sent.push(message as Record<string, unknown>);
    },
    async close(): Promise<void> {},
  };
  await server.connect(transport as unknown as Parameters<typeof server.connect>[0]);
  const request = async (id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    transport.onmessage?.({ jsonrpc: '2.0', id, method, params });
    for (let i = 0; i < 6_000; i += 1) {
      const reply = sent.find((m) => m['id'] === id);
      if (reply) return reply;
      await Bun.sleep(10);
    }
    throw new Error(`no reply to ${method}`);
  };
  try {
    await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sec-mcp', version: '0.0.0' } });
    transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return await run(async (id, name, args) => {
      const reply = await request(id, 'tools/call', { name, arguments: args });
      const result = reply['result'] as { isError?: boolean; content: { text: string }[] };
      return { isError: result.isError, text: result.content.map((c) => c.text).join('\n') };
    });
  } finally {
    await server.close().catch(() => undefined);
  }
}

describe('the MCP tool registry', () => {
  test('does not register the removed tools, in ALL_TOOLS or in the pinned baseline', () => {
    const names = new Set(ALL_TOOLS.map((t) => t.name));
    for (const n of REMOVED_TOOLS) expect({ n, registered: names.has(n) }).toEqual({ n, registered: false });
    const baseline = readFileSync(join(REPO_ROOT, 'baselines/mcp-tools.json'), 'utf8');
    for (const id of ['getPackReleaseCheckTool', 'previewPackTestsTool', 'getPackDevStatusTool', 'getReposetMapTool', 'getPackDoctorReleaseTool']) {
      expect(baseline.includes(`"${id}"`)).toBe(false);
    }
  });

  test('calling a removed tool by name is an unknown-tool error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-unknown-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    await withServer(root, async (call) => {
      let id = 10;
      for (const name of REMOVED_TOOLS) {
        const res = await call((id += 1), name, {});
        expect({ name, isError: res.isError, text: res.text }).toEqual({ name, isError: true, text: `Unknown tool: ${name}` });
      }
    });
  }, 60_000);
});

describe('pack release checks stay on the CLI', () => {
  test('get_release_readiness, get_dashboard_summary and get_self_audit load no pack contribution file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-release-'));
    roots.push(root);
    const marker = (name: string): string => join(root, `marker-${name}`);
    const probe = (name: string): string =>
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker(name))}, 'loaded');\nexport default [];\n`;
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    write(root, 'sharkcraft/sharkcraft.config.ts', "export default { projectName: 'fx' };\n");
    const dir = 'node_modules/@fx/probe';
    write(root, `${dir}/package.json`, JSON.stringify({ name: '@fx/probe', version: '0.0.1', sharkcraft: { manifest: './manifest.json' } }));
    write(
      root,
      `${dir}/manifest.json`,
      JSON.stringify({
        schema: 'sharkcraft.pack/v1',
        info: { name: '@fx/probe', version: '0.0.1' },
        contributions: { contextTestFiles: ['./inside.mjs'], agentTestFiles: ['../../outside.mjs'] },
      }),
    );
    write(root, `${dir}/inside.mjs`, probe('inside'));
    write(root, 'node_modules/outside.mjs', probe('outside'));
    const markers = (): string[] => readdirSync(root).filter((f) => f.startsWith('marker-')).sort();
    const clear = (): void => {
      for (const f of markers()) rmSync(join(root, f));
    };

    // Control: without the skip option the readiness builder does load both files, so the
    // fixture is live and the absence below is the skip's doing.
    const inspection = await inspectSharkcraft({ cwd: root });
    clear();
    await buildReleaseReadiness(inspection, {});
    expect(markers()).toEqual(['marker-inside', 'marker-outside']);
    clear();

    await withServer(root, async (call) => {
      let id = 10;
      // The server inspects on its first call; whatever that loads is the inherent set, not this tool's doing.
      await call((id += 1), 'get_project_overview', {});
      clear();
      for (const name of ['get_release_readiness', 'get_dashboard_summary', 'get_self_audit']) {
        const res = await call((id += 1), name, {});
        expect({ name, isError: res.isError, markers: markers() }).toEqual({ name, isError: false, markers: [] });
        if (name === 'get_release_readiness') expect(res.text).toContain('shrk packs release-check');
      }
    });
  }, 120_000);

  test('the readiness builder reports the skipped check by name', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-skip-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    const inspection = await inspectSharkcraft({ cwd: root });
    const report = await buildReleaseReadiness(inspection, { skipPackReleaseChecks: true });
    expect(report.skipped.map((c) => c.id)).toContain('pack-release-checks');
    const full = await buildReleaseReadiness(inspection, {});
    expect(full.skipped.map((c) => c.id)).not.toContain('pack-release-checks');
  }, 60_000);
});

describe('stdio is the only MCP transport', () => {
  async function freePort(): Promise<number> {
    return await new Promise((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const port = (s.address() as { port: number }).port;
        s.close(() => resolve(port));
      });
    });
  }
  async function accepts(port: number): Promise<boolean> {
    return await new Promise((resolve) => {
      const c = connect({ port, host: '127.0.0.1' });
      c.once('connect', () => {
        c.destroy();
        resolve(true);
      });
      c.once('error', () => resolve(false));
    });
  }

  for (const [label, argv] of [
    ['shrk mcp serve --http', ['run', CLI_MAIN, '--no-hints', 'mcp', 'serve']],
    ['the package entry --http', ['run', MCP_MAIN]],
  ] as const) {
    test(`${label} refuses with a usage error and binds no port`, async () => {
      const port = await freePort();
      const res = spawnSync('bun', [...argv, '--http', '--port', String(port)], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('HTTP transport was removed');
      expect(res.stderr).toContain('stdio');
      expect(await accepts(port)).toBe(false);
      expect(await accepts(4000)).toBe(false);
    }, 90_000);
  }
});

describe('tool descriptions that call a tool read-only', () => {
  test('qualify it where the tool spawns git or skips the pack release checks', () => {
    const spawnsGit = [
      'get_graph_impact_analysis',
      'get_review_packet',
      'get_quality_gate',
      'get_quality_report',
      'get_diff_check_report',
      'get_changed_boundary_report',
      'validate_change_context',
      'create_agent_contract',
      'create_execution_graph',
    ];
    const names = new Map(ALL_TOOLS.map((t) => [t.name, t.description]));
    for (const n of spawnsGit) {
      expect({ n, ok: names.get(n)?.includes('spawns `git`') }).toEqual({ n, ok: true });
    }
    for (const n of ['get_release_readiness', 'get_dashboard_summary', 'get_self_audit']) {
      expect({ n, ok: names.get(n)!.includes('does not run pack release checks') }).toEqual({ n, ok: true });
    }
  });
});

describe('a refused tool call reaches the client with its error text', () => {
  test('get_graph_impact_analysis without a target carries the code and message', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-error-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    await withServer(root, async (call) => {
      const res = await call(11, 'get_graph_impact_analysis', {});
      expect(res.isError).toBe(true);
      expect(res.text).toContain('invalid-input: One of `files`, `symbol`, or `gitref` is required.');
      expect(res.text).not.toBe('(empty)');
    });
  }, 60_000);
});

describe('which MCP modules may reference the code-loading entry points', () => {
  /** entry point -> the modules (relative to packages/mcp-server/src) allowed to name it. */
  const PINNED: Readonly<Record<string, readonly string[]>> = {
    // pack and reposet code loading: no MCP module
    runPackReleaseCheck: [],
    runPackReleaseChecksForReport: [],
    runPackTests: [],
    readPackManifest: [],
    buildPackDevStatus: [],
    buildReposetMap: [],
    importModuleViaLoader: [],
    safeImport: [],
    // the readiness builder: only with the skip option (asserted below)
    buildReleaseReadiness: ['tools/dashboard-summary.tool.ts', 'tools/release-readiness.tool.ts', 'tools/self-audit.tool.ts'],
    // the inherent set: the repository's config and its discovered packs
    inspectSharkcraft: ['server/create-mcp-server.ts'],
    loadProjectConfig: ['tools/delegate-analyze.tool.ts', 'tools/delegate-task.tool.ts'],
    loadConstructs: [
      'tools/adoption-checkpoint.tool.ts',
      'tools/construct-adoption-diff.tool.ts',
      'tools/construct-adoption.tool.ts',
      'tools/construct-inference.tool.ts',
      'tools/constructs.tool.ts',
      'tools/search.tool.ts',
    ],
    warmConstructCache: ['tools/r30-fuzzy-impact.tool.ts'],
    loadFeedbackRules: ['tools/r30-feedback-rules.tool.ts'],
    loadContextTests: ['tools/run-context-test.tool.ts'],
    loadAgentContractTests: ['tools/run-agent-test.tool.ts'],
    listPackHelpers: ['tools/r33-routing-helpers.tool.ts'],
    findPackHelper: ['tools/r33-routing-helpers.tool.ts'],
    loadPackManifest: [],
    loadBoundaryRulesFromFile: [],
    loadPackExtractors: [],
    buildRegistryWithPacks: [],
  };

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '__tests__') out.push(...sources(p));
      } else if (e.name.endsWith('.ts')) out.push(p);
    }
    return out;
  }
  const code = (file: string): string =>
    readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  test('only the pinned modules name each entry point', () => {
    const files = sources(SRC_ROOT);
    const actual: Record<string, string[]> = {};
    for (const name of Object.keys(PINNED)) {
      const re = new RegExp(`\\b${name}\\b`);
      actual[name] = files
        .filter((f) => re.test(code(f)))
        .map((f) => relative(SRC_ROOT, f).split('\\').join('/'))
        .sort();
    }
    const expected: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(PINNED)) expected[name] = [...list].sort();
    expect(actual).toEqual(expected);
  });

  test('every module that builds release readiness skips the pack release checks', () => {
    for (const rel of PINNED['buildReleaseReadiness']!) {
      const body = code(join(SRC_ROOT, rel));
      expect({ rel, skips: /skipPackReleaseChecks:\s*true/.test(body) }).toEqual({ rel, skips: true });
    }
  });

  test('the inventory finds the files it should', () => {
    expect(existsSync(join(SRC_ROOT, 'tools/self-audit.tool.ts'))).toBe(true);
  });
});
