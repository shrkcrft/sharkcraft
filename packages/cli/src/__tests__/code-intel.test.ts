import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentTsconfigPathsDigest, GraphStore } from '@shrkcrft/graph';
import { codeIntelCommand } from '../commands/code-intel.command.ts';

function makeArgs(positional: string[], flags: Record<string, string | boolean> = {}, cwd?: string): {
  positional: string[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
} {
  const flagMap = new Map<string, string | boolean>();
  if (cwd) flagMap.set('cwd', cwd);
  for (const [k, v] of Object.entries(flags)) flagMap.set(k, v);
  return { positional, flags: flagMap, multiFlags: new Map() };
}

function capture(): { restore: () => string } {
  const orig = process.stdout.write.bind(process.stdout);
  let body = '';
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  return {
    restore() {
      process.stdout.write = orig;
      return body;
    },
  };
}

function writeJson(root: string, rel: string, body: unknown): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, JSON.stringify(body, null, 2), 'utf8');
}

/** A graph manifest published by the real store writer (alpha.33 layout), with the given fields. */
function writeGraph(root: string, fields: Record<string, unknown>): void {
  new GraphStore(root).writeSnapshot([], [], [], {
    projectRoot: root,
    lastIndexedAt: new Date().toISOString(),
    lastIndexDurationMs: 0,
    filesIndexed: 0,
    nodesByKind: {},
    edgesByKind: {},
    workspacePackages: [],
    tsconfigPathsDigest: currentTsconfigPathsDigest(root),
    ...fields,
  } as Parameters<GraphStore['writeSnapshot']>[3]);
}

describe('shrk code-intel', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'shrk-code-intel-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('empty project — surfaces the graph "no index yet" info hint', async () => {
    const cap = capture();
    const code = await codeIntelCommand.run(makeArgs([], {}, root));
    const out = cap.restore();
    expect(code).toBe(0);
    expect(out).toContain('Code-intelligence state');
    // The doctor builds the graph Info check even when no state exists.
    expect(out).toContain('code-intelligence-graph');
    expect(out).toContain('No code graph indexed yet');
  });

  test('--json emits a stable schema with summary + checks', async () => {
    writeGraph(root, {
      lastIndexedAt: new Date().toISOString(),
      filesIndexed: 1,
      nodesByKind: { file: 1 },
      edgesByKind: {},
    });
    const cap = capture();
    const code = await codeIntelCommand.run(makeArgs([], { json: true }, root));
    const out = cap.restore();
    expect(code).toBe(0);
    const json = JSON.parse(out);
    expect(json.schema).toBe('sharkcraft.code-intelligence-state/v1');
    expect(json.summary).toBeDefined();
    expect(json.checks).toBeInstanceOf(Array);
    expect(json.checks.length).toBeGreaterThanOrEqual(1);
  });

  test('--check filters to a single id', async () => {
    writeGraph(root, {
      lastIndexedAt: new Date().toISOString(),
      filesIndexed: 1,
      nodesByKind: { file: 1 },
      edgesByKind: {},
    });
    writeJson(root, '.sharkcraft/quality-gates/last.json', {
      schema: 'sharkcraft.quality-gate-report/v1',
      overall: 'pass',
      startedAt: new Date().toISOString(),
      totalDurationMs: 50,
      counts: { pass: 1, fail: 0, warn: 0, skipped: 0 },
      gates: [],
      diagnostics: [],
    });
    const cap = capture();
    const code = await codeIntelCommand.run(
      makeArgs([], { json: true, check: 'code-intelligence-graph' }, root),
    );
    const out = cap.restore();
    expect(code).toBe(0);
    const json = JSON.parse(out);
    expect(json.totalChecks).toBe(1);
    expect(json.checks[0].id).toBe('code-intelligence-graph');
  });

  test('--only narrows by severity', async () => {
    writeGraph(root, {
      lastIndexedAt: new Date().toISOString(),
      filesIndexed: 1,
      nodesByKind: { file: 1 },
      edgesByKind: {},
    });
    const cap = capture();
    const code = await codeIntelCommand.run(makeArgs([], { json: true, only: 'ok' }, root));
    const out = cap.restore();
    expect(code).toBe(0);
    const json = JSON.parse(out);
    for (const c of json.checks) expect(c.severity).toBe('ok');
  });

  test('--markdown emits a sectioned PR-friendly report', async () => {
    // A COMPLETE store, so the divergence check can actually run. `meta.json`
    // alone is a partial store, and the digest reports "not verified" for it
    // rather than inventing a verdict from the timestamp.
    writeJson(root, '.sharkcraft/graph/files.json', {});
    writeGraph(root, {
      lastIndexedAt: new Date().toISOString(),
      filesIndexed: 1,
      nodesByKind: { file: 1 },
      edgesByKind: {},
    });
    const cap = capture();
    const code = await codeIntelCommand.run(makeArgs([], { markdown: true }, root));
    const out = cap.restore();
    expect(code).toBe(0);
    expect(out).toContain('# SharkCraft code-intelligence state');
    expect(out).toContain('| ok |');
    expect(out).toContain('### ✓ `code-intelligence-graph`');
  });

  test('--stale-days no longer governs the graph verdict, but still governs the bridge', async () => {
    // The graph index answers to working-tree divergence, not to a clock. The
    // age threshold survives for the stored artefacts that have no working-tree
    // counterpart to diverge from, like the rule-graph bridge.
    writeGraph(root, {
      lastIndexedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      filesIndexed: 1,
      nodesByKind: { file: 1 },
      edgesByKind: {},
    });
    writeJson(root, '.sharkcraft/graph/files.json', {});
    writeJson(root, '.sharkcraft/bridge/meta.json', {
      schema: 'sharkcraft.rule-graph/v1',
      lastBuiltAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      digest: 'cafe',
      nodesByKind: { rule: 1 },
      edgesByKind: {},
      sourceCounts: { rule: 1 },
    });
    const cap = capture();
    const code = await codeIntelCommand.run(
      makeArgs([], { json: true, 'stale-days': '1' }, root),
    );
    const out = cap.restore();
    expect(code).toBe(0);
    const json = JSON.parse(out);
    const graph = json.checks.find(
      (c: { id: string }) => c.id === 'code-intelligence-graph',
    );
    expect(graph.severity).toBe('ok');
    const bridge = json.checks.find(
      (c: { id: string }) => c.id === 'code-intelligence-rule-graph',
    );
    expect(bridge.severity).toBe('warning');
  });
});
