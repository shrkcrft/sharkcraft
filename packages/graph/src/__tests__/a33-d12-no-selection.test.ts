import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  analyzeTestImpact,
  buildTestImpactSelection,
  inspectSharkcraft,
  testSelectionWorkspaceRoot,
  type ITestImpact,
} from '@shrkcrft/inspector';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { analyzeTestImpactSelectionReadOnly, createTestImpactGraphSource } from '../query/test-impact-graph-source.ts';
import { GraphQueryApi } from '../query/query-api.ts';

/**
 * alpha.33 D12 — an analysis that is not `pass` gets no selection, attempt or commands, and the
 * build does none of the pinning or digest work for it. The reason names the class: conclusively
 * unverifiable, or verification temporarily unavailable.
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const TEMPLATE = {
  id: 'vitest-specs',
  default: true,
  scope: 'specs',
  cwd: 'workspace',
  argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'],
};

function workspace(): string {
  const root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-d12-')));
  roots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true }),
    'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([TEMPLATE])} };\n`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.spec.ts': "import { a } from './a';\nvoid a;\n",
    'README.md': '# readme\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  buildFullIndex({ projectRoot: root });
  return root;
}

type IndexState = 'current' | 'stale';

/** The graph source, with a count of the calls the selection build makes into it (analysis calls are not counted). */
async function analyzed(root: string, files: string[], state: IndexState = 'current') {
  const inspection = await inspectSharkcraft({ cwd: root });
  const source = createTestImpactGraphSource({
    projectRoot: root,
    api: GraphQueryApi.fromStore(root),
    index: { state, behind: 0, lastIndexedAt: null },
  });
  const impact = analyzeTestImpact(inspection, { files, graph: source });
  const calls: string[] = [];
  const graph = new Proxy(source, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function'
        ? (...a: unknown[]) => {
            calls.push(String(prop));
            return (v as (...x: unknown[]) => unknown).apply(target, a);
          }
        : v;
    },
  });
  const build = (i: ITestImpact): ITestImpact =>
    buildTestImpactSelection(i, { inspection, graph, workspaceRoot: testSelectionWorkspaceRoot(root) });
  return { impact, build, calls };
}

describe('D12: no selection for an analysis that cannot pass', () => {
  test('a current index with an incomplete analysis is conclusive: no selection, no digest work', async () => {
    const root = workspace();
    const { impact, build, calls } = await analyzed(root, ['README.md']);
    expect(impact.index.state).toBe('current');
    expect(impact.verdict).toBe('not-verified');
    const r = build(impact);
    expect(r.selection).toBeUndefined();
    expect(r.attempt).toBeUndefined();
    expect(r.commands).toBeUndefined();
    expect(r.verdict).toBe('not-verified');
    expect(r.selectionUnavailable).toContain('conclusively unverifiable');
    expect(r.selectionUnavailable).toContain('input-not-in-graph');
    expect(r.selectionUnavailable).toContain('could never settle it pass');
    expect(r.selectionUnavailable).not.toContain('may pass');
    // No generation read, no pinning, no forward closure.
    expect(calls).toEqual([]);
  });

  test('an index that is not current is temporarily unavailable: no selection, the temporary reason', async () => {
    const root = workspace();
    const { impact, build, calls } = await analyzed(root, ['src/a.ts'], 'stale');
    expect(impact.verdict).toBe('not-verified');
    const r = build(impact);
    expect(r.selection).toBeUndefined();
    expect(r.attempt).toBeUndefined();
    expect(r.commands).toBeUndefined();
    expect(r.selectionUnavailable).toContain('temporarily unavailable');
    expect(r.selectionUnavailable).toContain('index stale');
    expect(r.selectionUnavailable).toContain('may pass');
    expect(r.selectionUnavailable).not.toContain('conclusively');
    expect(calls).toEqual([]);
  });

  test('on a stale index the codes of the stale walk are temporary, never conclusive', async () => {
    const root = workspace();
    const { impact, build } = await analyzed(root, ['README.md'], 'stale');
    expect(impact.completeness.reasons.map((c) => c.code)).toContain('input-not-in-graph');
    const r = build(impact);
    expect(r.selectionUnavailable).toContain('temporarily unavailable');
    expect(r.selectionUnavailable).toContain('input-not-in-graph');
    expect(r.selectionUnavailable).not.toContain('conclusively');
    expect(r.selectionUnavailable).not.toContain('could never');
  });

  test('a deleted input in no retained generation on a current index: no promise of a pass, no claim of never', async () => {
    const root = workspace();
    // A path that is on no disk and in no generation (a typo) reads as a deleted input.
    const { impact, build } = await analyzed(root, ['src/ghost.ts']);
    expect(impact.completeness.reasons.map((c) => c.code)).toContain('deleted-file-history-unavailable');
    const r = build(impact);
    expect(r.selection).toBeUndefined();
    expect(r.selectionUnavailable).toContain('deleted-file-history-unavailable');
    expect(r.selectionUnavailable).not.toContain('may pass');
    expect(r.selectionUnavailable).not.toContain('conclusively');
  });

  test('a pass analysis is unchanged: selection, attempt and commands', async () => {
    const root = workspace();
    const { impact, build, calls } = await analyzed(root, ['src/a.ts']);
    expect(impact.verdict).toBe('pass');
    const r = build(impact);
    expect(r.selectionUnavailable).toBeUndefined();
    expect(r.selection?.specs.map((s) => s.path)).toEqual(['src/b.spec.ts']);
    expect(r.attempt?.id).toBeTruthy();
    expect(r.commands?.length).toBe(1);
    expect(calls).toContain('forwardClosure');
  });

  test('the MCP path on a partial result: no selection, nothing written', async () => {
    const root = workspace();
    const inspection = await inspectSharkcraft({ cwd: root });
    const r = analyzeTestImpactSelectionReadOnly(inspection, { files: ['README.md'] }, testSelectionWorkspaceRoot(root));
    expect(r.verdict).toBe('not-verified');
    expect(r.selection).toBeUndefined();
    expect(r.attempt).toBeUndefined();
    expect(r.commands).toBeUndefined();
    expect(r.selectionUnavailable).toContain('conclusively unverifiable');
    expect(existsSync(join(root, '.sharkcraft', 'reports', 'tests'))).toBe(false);
  });
});
