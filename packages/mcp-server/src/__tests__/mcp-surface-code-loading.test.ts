import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { buildReleaseReadiness, inspectSharkcraft } from '@shrkcrft/inspector';
import { createSharkcraftServer } from '../server/create-mcp-server.ts';
import type { IToolDefinition } from '../server/tool-definition.ts';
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
  extraTools: readonly IToolDefinition[] = [],
): Promise<T> {
  const { server, state } = createSharkcraftServer({ name: 'sec-mcp', version: '0.0.0', cwd, verbose: false });
  for (const t of extraTools) state.toolsByName.set(t.name, t);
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
  // Slots that only the per-pack release check loads (the doctor and the registry loaders do not),
  // one inside the pack and one at a path outside it. Every fixture has its own root and marker
  // paths: a module loaded earlier in this process is cached by path, so a shared fixture would
  // make any later "no marker" result meaningless.
  function markerFixture(tag: string): { root: string; markers: () => string[] } {
    const root = mkdtempSync(join(tmpdir(), `shrk-secmcp-release-${tag}-`));
    roots.push(root);
    const probe = (name: string): string =>
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(root, `marker-${name}`))}, 'loaded');\nexport default [];\n`;
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    // No repository config: with one, the doctor and registry loaders load every pack slot too,
    // and no slot would be loaded only by the release check.
    const dir = 'node_modules/@fx/probe';
    write(root, `${dir}/package.json`, JSON.stringify({ name: '@fx/probe', version: '0.0.1', sharkcraft: { manifest: './manifest.json' } }));
    write(
      root,
      `${dir}/manifest.json`,
      JSON.stringify({
        schema: 'sharkcraft.pack/v1',
        info: { name: '@fx/probe', version: '0.0.1' },
        contributions: { docReferenceFiles: ['./inside.mjs'], generatedArtifactFiles: ['../../outside.mjs'] },
      }),
    );
    write(root, `${dir}/inside.mjs`, probe('inside'));
    write(root, 'node_modules/outside.mjs', probe('outside'));
    return { root, markers: () => readdirSync(root).filter((f) => f.startsWith('marker-')).sort() };
  }

  test('control: the release check does load both fixture files when it runs', async () => {
    const { root, markers } = markerFixture('control');
    const inspection = await inspectSharkcraft({ cwd: root });
    expect(markers()).toEqual([]);
    await buildReleaseReadiness(inspection, {});
    expect(markers()).toEqual(['marker-inside', 'marker-outside']);
  }, 120_000);

  for (const name of ['get_release_readiness', 'get_dashboard_summary', 'get_self_audit']) {
    test(`${name} runs no pack release check: its own fixture root sees no marker`, async () => {
      const { root, markers } = markerFixture(name);
      // The self audit runs readiness only in the tool's own repository.
      if (name === 'get_self_audit') {
        write(root, 'package.json', JSON.stringify({ name: 'sharkcraft', version: '0.0.0' }));
        write(root, 'packages/cli/package.json', JSON.stringify({ name: '@shrkcrft/cli', version: '0.0.0' }));
        write(root, 'packages/inspector/package.json', '{}');
        write(root, 'packages/mcp-server/package.json', '{}');
      }
      await withServer(root, async (call) => {
        const res = await call(11, name, {});
        expect({ name, isError: res.isError }).toEqual({ name, isError: false });
      });
      expect({ name, markers: markers() }).toEqual({ name, markers: [] });
    }, 120_000);
  }

  /** A repository that the self audit treats as the tool's own, optionally with one valid discovered pack. */
  function readinessFixture(withPack: boolean): string {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-skip-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'sharkcraft', version: '0.0.0' }));
    write(root, 'packages/cli/package.json', JSON.stringify({ name: '@shrkcrft/cli', version: '0.0.0' }));
    write(root, 'packages/inspector/package.json', '{}');
    write(root, 'packages/mcp-server/package.json', '{}');
    if (withPack) {
      const dir = 'node_modules/@fx/plain';
      write(root, `${dir}/package.json`, JSON.stringify({ name: '@fx/plain', version: '0.0.1', sharkcraft: { manifest: './manifest.json' } }));
      write(root, `${dir}/manifest.json`, JSON.stringify({ schema: 'sharkcraft.pack/v1', info: { name: '@fx/plain', version: '0.0.1' }, contributions: {} }));
    }
    return root;
  }
  const run = async (root: string, name: string): Promise<any> => {
    const inspection = await inspectSharkcraft({ cwd: root });
    const tool = ALL_TOOLS.find((t) => t.name === name)!;
    return (await tool.handler({}, { inspection, cwd: root, allTools: ALL_TOOLS })).data;
  };

  test('with a discovered pack, the three tools do not report ready or pass, and name the cause', async () => {
    const root = readinessFixture(true);
    const inspection = await inspectSharkcraft({ cwd: root });
    const report = await buildReleaseReadiness(inspection, { skipPackReleaseChecks: true });
    expect(report.ready).toBe(false);
    const cause = report.blockers.find((c) => c.id === 'pack-release-checks');
    expect(cause?.message).toContain('were not run');
    expect(cause?.suggestion).toContain('shrk packs release-check');
    const doctor = [...report.passed, ...report.warnings, ...report.blockers].find((c) => c.id === 'pack-doctor');
    expect(doctor?.title).not.toContain('release-aware');
    expect(doctor?.message).not.toContain('clean');

    const readiness = await run(root, 'get_release_readiness');
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers.map((c: { id: string }) => c.id)).toContain('pack-release-checks');
    const summary = await run(root, 'get_dashboard_summary');
    expect(summary.releaseReadiness.ready).toBe(false);
    expect(summary.releaseReadiness.blockers).toBeGreaterThan(0);
    const audit = await run(root, 'get_self_audit');
    expect(audit.isSharkcraftRepo).toBe(true);
    expect(audit.findings.find((f: { id: string }) => f.id === 'release-readiness').status).toBe('fail');
  }, 120_000);

  test('with no pack to check, the skip option changes nothing', async () => {
    const root = readinessFixture(false);
    const inspection = await inspectSharkcraft({ cwd: root });
    const skipped = await buildReleaseReadiness(inspection, { skipPackReleaseChecks: true });
    const full = await buildReleaseReadiness(inspection, {});
    const ids = (r: typeof full): string[] => [...r.blockers, ...r.warnings, ...r.passed, ...r.skipped].map((c) => `${c.id}:${c.status}:${c.title}:${c.message}`).sort();
    expect(skipped.ready).toBe(full.ready);
    expect(ids(skipped)).toEqual(ids(full));
  }, 120_000);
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

  test('the unknown-flag text for mcp serve does not list the removed flags as accepted', () => {
    const res = spawnSync('bun', ['run', CLI_MAIN, '--no-hints', 'mcp', 'serve', '--bogus'], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(res.stderr).toContain('Accepts: --verbose, --watch');
    expect(res.stderr).not.toMatch(/Accepts:.*--(http|port|host)/);
  }, 90_000);

  for (const [label, argv] of [
    ['shrk mcp serve --http', ['run', CLI_MAIN, '--no-hints', 'mcp', 'serve']],
    ['the package entry --http', ['run', MCP_MAIN]],
  ] as const) {
    for (const flags of [['--port'], ['--host'], ['--http=false'], ['--port=0'], ['--host', '127.0.0.1']]) {
      test(`${label} refuses ${flags.join(' ')}, whatever its value`, () => {
        const res = spawnSync('bun', [...argv, ...flags], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          timeout: 60_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(res.status).toBe(2);
        expect(res.stderr).toContain('HTTP transport was removed');
      }, 90_000);
    }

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

describe('a structured error is an error result, and never echoes a file', () => {
  test('a tool that returns only `error` reaches the client as isError with the text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-iserror-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    const tool: IToolDefinition = {
      name: 'zz_error_only',
      description: 'test tool',
      inputSchema: { type: 'object' },
      handler: () => ({ error: { code: 'refused', message: 'refused for a reason' } }),
    };
    await withServer(root, async (call) => {
      const res = await call(11, 'zz_error_only', {});
      expect(res).toEqual({ isError: true, text: 'refused: refused for a reason' });
    }, [tool]);
  }, 60_000);

  test('a caller-named file that is not valid JSON is reported by class, without its content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-filefail-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    write(root, 'secret.json', 'TOPSECRET-content-that-is-not-json');
    write(root, 'contract.json', '{ "api": "TOPSECRET-in-bad-json" ');
    await withServer(root, async (call) => {
      const cases: [string, Record<string, unknown>, string][] = [
        ['get_contract_status', { contractPath: 'contract.json' }, 'Contract file not valid JSON'],
        ['get_memory_diff', { oldPath: 'secret.json' }, 'Snapshot file not valid JSON'],
      ];
      let id = 20;
      for (const [name, args, want] of cases) {
        const res = await call((id += 1), name, args);
        expect({ name, isError: res.isError, has: res.text.includes(want), leaks: res.text.includes('TOPSECRET') }).toEqual({
          name,
          isError: true,
          has: true,
          leaks: false,
        });
      }
    });
  }, 60_000);
});

describe('no tool result echoes a caller-named file or its path', () => {
  test('uncaught reads, not-found texts and the generic failure carry a class only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-secmcp-echo-'));
    roots.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'fx', version: '0.0.0' }));
    write(root, 'bad.json', 'MARKERQQ is not json');
    write(root, 'snapshot.json', '{}');
    const throwing = (name: string, make: () => Error): IToolDefinition => ({
      name,
      description: 'test tool',
      inputSchema: { type: 'object' },
      handler: () => {
        throw make();
      },
    });
    const errno = Object.assign(new Error(`ENOENT: no such file or directory, open '${root}/MARKERQQ'`), { code: 'ENOENT' });
    await withServer(
      root,
      async (call) => {
        const cases: [string, Record<string, unknown>][] = [
          ['simulate_plan', { planPath: join(root, 'bad.json') }],
          ['simulate_plan', { planPath: join(root, 'missing-MARKERQQ.json') }],
          ['query_execution_graph', { query: 'x', graphPath: 'bad.json' }],
          ['query_execution_graph', { query: 'x', graphPath: 'missing-MARKERQQ.json' }],
          ['get_memory_diff', { oldPath: 'snapshot.json', newPath: 'bad.json' }],
          ['get_memory_diff', { oldPath: 'snapshot.json', newPath: 'missing-MARKERQQ.json' }],
          ['get_contract_status', { contractPath: 'missing-MARKERQQ.json' }],
          ['zz_syntax', {}],
          ['zz_errno', {}],
        ];
        let id = 30;
        for (const [name, args] of cases) {
          const res = await call((id += 1), name, args);
          expect({ name, args, isError: res.isError, marker: res.text.includes('MARKERQQ'), path: res.text.includes(root) }).toEqual({
            name,
            args,
            isError: true,
            marker: false,
            path: false,
          });
        }
        expect((await call(99, 'zz_syntax', {})).text).toBe('Tool "zz_syntax" failed (SyntaxError)');
        expect((await call(100, 'zz_errno', {})).text).toBe('Tool "zz_errno" failed (ENOENT)');
        expect((await call(101, 'simulate_plan', { planPath: join(root, 'bad.json') })).text).toContain('Plan file not valid JSON');
      },
      [throwing('zz_syntax', () => new SyntaxError('Unexpected token MARKERQQ')), throwing('zz_errno', () => errno)],
    );
  }, 60_000);
});

describe('which MCP modules may reference the code-loading entry points', () => {
  /** entry point -> the modules (relative to packages/mcp-server/src) allowed to name it. */
  const PINNED: Readonly<Record<string, readonly string[]>> = {
    // Pack and reposet code loading that a caller can steer or that the CLI alone should run: no MCP module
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
    // Inherent entries (labelled as such): the MCP server already loads the repository's config and
    // every discovered pack's contributions, at start and in the registry-backed tools. These pins
    // do not remove that; they make a new reference show up in review.
    buildPackDoctorReportAsync: ['tools/doctor-packs.tool.ts'],
    collectRegistryOutcomes: [],
    detectUnregisteredExports: [],
    loadPackHelpers: [],
    loadScaffoldPatternsFromInspection: ['tools/scaffold-patterns.tool.ts'],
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
