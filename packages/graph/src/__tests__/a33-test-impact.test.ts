import { describe, expect, spyOn, test } from 'bun:test';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  analyzeTestImpact,
  inspectSharkcraft,
  type ISharkcraftInspection,
  type ITestImpact,
  type ITestImpactGraphSource,
  type ITestImpactIndex,
} from '@shrkcrft/inspector';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { detectGraphFreshness, graphFreshnessBehind } from '../indexer/incremental-updater.ts';
import {
  analyzeTestImpactReadOnly,
  createTestImpactGraphSource,
  openTestImpactGraphReadOnly,
} from '../query/test-impact-graph-source.ts';
import { GraphQueryApi } from '../query/query-api.ts';
import { GraphStore } from '../store/graph-store.ts';
import { walkGraphSources } from '../indexer/graph-walk.ts';

/**
 * alpha.33 WP4 — test impact v2 over a real graph (V2.5–V2.16, V12.12, V12.13,
 * V12.15, V12.16, V12.18, V12.19; the MCP read-only invariant).
 */

const CURRENT: ITestImpactIndex = { state: 'current', behind: 0, lastIndexedAt: null };

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-ti-'));
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function write(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

function sourceOf(root: string, index: ITestImpactIndex = CURRENT, baseline?: ReturnType<typeof detectGraphFreshness>): ITestImpactGraphSource {
  return createTestImpactGraphSource({
    projectRoot: root,
    api: GraphQueryApi.fromStore(root),
    index,
    ...(baseline ? { baseline } : {}),
  });
}

async function analyze(root: string, files: string[], source: ITestImpactGraphSource, maxDepth?: number): Promise<ITestImpact> {
  const inspection = await inspectSharkcraft({ cwd: root });
  return analyzeTestImpact(inspection, { files, graph: source, ...(maxDepth !== undefined ? { maxDepth } : {}) });
}

/** A source whose walk first runs `act` (a change to the tree), so the analysis context sees it as happening during the analysis. */
function mutating(source: ITestImpactGraphSource, act: () => void): ITestImpactGraphSource {
  let done = false;
  return {
    ...source,
    closure(roots, options) {
      if (!done) {
        done = true;
        act();
      }
      return source.closure(roots, options);
    },
  };
}

const chain = (): Record<string, string> => ({
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
  'src/c.ts': "import { b } from './b';\nexport const c = b;\n",
  'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
  'src/c.spec.ts': "import { c } from './c';\nvoid c;\n",
});

const codes = (r: ITestImpact): string[] => r.completeness.reasons.map((c) => c.code);

describe('alpha.33 test impact v2 (engine over a real graph)', () => {
  test('V2.5: A <- B <- C, each with a spec: distances 2 and 3, reason imports-changed via A; verdict pass', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.schema).toBe('sharkcraft.test-impact/v2');
      expect(r.specs.map((s) => s.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
      expect(r.specs[0]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/a.ts', distance: 2, viaCount: 1 }]);
      expect(r.specs[1]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/a.ts', distance: 3, viaCount: 1 }]);
      expect(r.analysis.method).toBe('import-graph');
      expect(r.completeness).toEqual({ status: 'complete', reasons: [] });
      expect(r.verdict).toBe('pass');
      expect(r.inputs).toEqual([{ path: 'src/a.ts', state: 'modified', inGraph: true }]);
      expect(r.totals).toEqual({ specs: 2, impactedProjects: 1, testProjects: 1 });
      expect(r as unknown as Record<string, unknown>).not.toHaveProperty('commands');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.6: a tsconfig alias and an export * barrel are followed', async () => {
    const root = project({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] } } }),
      'src/lib/impl.ts': 'export const v = 1;\n',
      'src/lib/index.ts': "export * from './impl';\n",
      'src/app.ts': "import { v } from './lib';\nexport const x = v;\n",
      'src/app.spec.ts': "import { x } from './app';\nvoid x;\n",
      'src/via-alias.spec.ts': "import { v } from '@lib/impl';\nvoid v;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/lib/impl.ts'], sourceOf(root));
      expect(r.specs.map((s) => s.path)).toEqual(['src/app.spec.ts', 'src/via-alias.spec.ts']);
      expect(r.specs.find((s) => s.path === 'src/app.spec.ts')!.reasons[0]!.distance).toBe(3);
      expect(r.specs.find((s) => s.path === 'src/via-alias.spec.ts')!.reasons[0]!.distance).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.7: a type-only import and a dynamic import() are followed, and the edge kinds are named', async () => {
    const root = project({
      'src/a.ts': 'export type T = number;\nexport const a = 1;\n',
      'src/type.spec.ts': "import type { T } from './a';\nconst t: T = 1;\nvoid t;\n",
      'src/dyn.spec.ts': "export const load = () => import('./a');\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.specs.map((s) => s.path)).toEqual(['src/dyn.spec.ts', 'src/type.spec.ts']);
      expect(r.analysis.edgeKinds).toEqual(['imports-file']);
      expect(r.analysis.followsTypeOnly).toBe(true);
      expect(r.analysis.followsDynamic).toBe(true);
      expect(r.analysis.blindTo.length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.8: a changed spec and a spec named after an input carry reasons changed and sibling', async () => {
    const root = project({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.spec.ts': 'export {};\n',
      'src/bar.spec.ts': 'export {};\n',
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/foo.ts', 'src/bar.spec.ts'], sourceOf(root));
      expect(r.specs.map((s) => [s.path, s.reasons])).toEqual([
        ['src/bar.spec.ts', [{ kind: 'changed' }]],
        ['src/foo.spec.ts', [{ kind: 'sibling', via: 'src/foo.ts' }]],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.9: an unresolved import that names an input (a file added after the index) makes the result partial', async () => {
    const root = project({
      'src/user.ts': "import { q } from './zz/q';\nexport const u = q;\n",
      'src/user.spec.ts': "import { u } from './user';\nvoid u;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, 'src/zz/q.ts', 'export const q = 1;\n');
      const r = await analyze(root, ['src/zz/q.ts'], sourceOf(root, { state: 'stale', behind: 1, lastIndexedAt: null }, detectGraphFreshness(root)));
      expect(codes(r)).toEqual(['index-not-current', 'input-not-in-graph', 'unresolved-input']);
      expect(r.completeness.reasons.find((c) => c.code === 'unresolved-input')!.detail).toContain('src/user.ts');
      expect(r.completeness.status).toBe('none');
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.10 / V12.18: two inputs whose closures overlap give each spec once, with the minimum distance, via the smaller root, viaCount 2 at a tie', async () => {
    const root = project({
      'src/a1.ts': 'export const a1 = 1;\n',
      'src/a2.ts': 'export const a2 = 2;\n',
      'src/mid.ts': "import { a1 } from './a1';\nexport const m = a1;\n",
      'src/tie.spec.ts': "import { a1 } from './a1';\nimport { a2 } from './a2';\nvoid a1; void a2;\n",
      'src/deep.spec.ts': "import { m } from './mid';\nimport { a2 } from './a2';\nvoid m; void a2;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a2.ts', 'src/a1.ts'], sourceOf(root));
      expect(r.specs.map((s) => s.path)).toEqual(['src/deep.spec.ts', 'src/tie.spec.ts']);
      expect(r.specs[0]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/a2.ts', distance: 1, viaCount: 1 }]);
      expect(r.specs[1]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/a1.ts', distance: 1, viaCount: 2 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.11: a cycle ends and lists each file once', async () => {
    const root = project({
      'src/x.ts': "import { y } from './y';\nexport const x = y;\n",
      'src/y.ts': "import { x } from './x';\nexport const y = x;\n",
      'src/x.spec.ts': "import { x } from './x';\nvoid x;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/x.ts'], sourceOf(root));
      expect(r.specs.map((s) => s.path)).toEqual(['src/x.spec.ts']);
      expect(r.completeness.status).toBe('complete');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.12: the same input twice gives byte-identical JSON', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const one = JSON.stringify(await analyze(root, ['src/a.ts', 'src/b.ts'], sourceOf(root)));
      const two = JSON.stringify(await analyze(root, ['src/b.ts', 'src/a.ts'], sourceOf(root)));
      expect(two).toBe(one);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.15: an input outside the graph is input-not-in-graph and NOT VERIFIED; no usable index gives file-name', async () => {
    const root = project({ ...chain(), 'docs/readme.md': '# hi\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['docs/readme.md'], sourceOf(root));
      expect(codes(r)).toContain('input-not-in-graph');
      expect(r.inputs).toEqual([{ path: 'docs/readme.md', state: 'added', inGraph: false }]);
      expect(r.verdict).toBe('not-verified');
      expect(r.completeness.status).toBe('none');
      const inspection = await inspectSharkcraft({ cwd: root });
      for (const state of ['missing', 'corrupt'] as const) {
        const x = analyzeTestImpact(inspection, { files: ['src/a.ts'], index: { state, behind: 0, lastIndexedAt: null } });
        expect(x.index.state).toBe(state);
        expect(x.analysis.method).toBe('file-name');
        expect(x.verdict).toBe('not-verified');
        expect(codes(x)).toContain('index-not-current');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.16: an input with no importers on a current index: empty selection, complete', async () => {
    const root = project({ 'src/lonely.ts': 'export const l = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/lonely.ts'], sourceOf(root));
      expect(r.specs).toEqual([]);
      expect(r.completeness).toEqual({ status: 'complete', reasons: [] });
      expect(r.verdict).toBe('pass');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a depth limit is reported as depth-limit and the verdict is not a pass', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root), 1);
      expect(codes(r)).toContain('depth-limit');
      expect(r.analysis.maxDepth).toBe(1);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a stale index is index-not-current and NOT VERIFIED even with a clean walk', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root, { state: 'stale', behind: 3, lastIndexedAt: null }));
      expect(codes(r)).toContain('index-not-current');
      expect(r.verdict).toBe('not-verified');
      expect(r.specs.length).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.19: a reached *.unit-spec.ts is an unclassified test candidate and the result is partial', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/a.unit-spec.ts': "import { a } from './a';\nvoid a;\n",
      'e2e/flow.ts': "import { a } from '../src/a';\nvoid a;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.unclassifiedTestCandidates.map((u) => u.path)).toEqual(['e2e/flow.ts', 'src/a.unit-spec.ts']);
      expect(r.specs).toEqual([]);
      expect(r.completeness.status).toBe('partial');
      expect(codes(r)).toEqual(['unclassified-test-candidates']);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ownership: impacted projects include a project with no spec; testProjects only those with selected specs (AD-9)', async () => {
    const root = project({
      'libs/time/project.json': JSON.stringify({ name: 'time' }),
      'libs/time/src/now.ts': 'export const now = 1;\n',
      'libs/ui/project.json': JSON.stringify({ name: 'ui' }),
      'libs/ui/src/clock.ts': "import { now } from '../../time/src/now';\nexport const c = now;\n",
      'libs/app/project.json': JSON.stringify({ name: 'app' }),
      'libs/app/src/page.ts': "import { c } from '../../ui/src/clock';\nexport const p = c;\n",
      'libs/app/src/page.spec.ts': "import { p } from './page';\nvoid p;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['libs/time/src/now.ts'], sourceOf(root));
      expect(r.impactedProjects.map((p) => [p.name, p.minDistance, p.selectedSpecs])).toEqual([
        ['app', 2, 1],
        ['time', 0, 0],
        ['ui', 1, 0],
      ]);
      expect(r.testProjects).toEqual([{ name: 'app', root: 'libs/app', selectedSpecs: 1 }]);
      expect(r.specs[0]!.project).toBe('app');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 test impact: history of a deleted input (AD-4′)', () => {
  const refresh = (root: string): ReturnType<typeof refreshGraphIndex> =>
    refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', keepSnapshot: true });

  function refreshedSource(root: string, r: ReturnType<typeof refreshGraphIndex>): ITestImpactGraphSource {
    expect([GraphIndexState.Refreshed, GraphIndexState.Current]).toContain(r.state);
    return createTestImpactGraphSource({
      projectRoot: root,
      api: new GraphQueryApi(r.snapshot!),
      index: { state: 'refreshed', behind: 0, lastIndexedAt: null },
    });
  }

  test('V2.13: a deleted input, store not yet refreshed: its prior importers specs are selected', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/a.ts'));
      const f = detectGraphFreshness(root);
      const r = await analyze(root, ['src/a.ts'], sourceOf(root, { state: 'stale', behind: graphFreshnessBehind(f), lastIndexedAt: null }, f));
      expect(r.inputs).toEqual([{ path: 'src/a.ts', state: 'deleted', inGraph: true }]);
      expect(r.specs.map((s) => s.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
      expect(r.verdict).toBe('not-verified');
      expect(codes(r)).toContain('index-not-current');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.15: A deleted, B imported A, B spec imports B: refreshed store, the spec at distance 2 via A, historicalEdges', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
      'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/a.ts'));
      const r = await analyze(root, ['src/a.ts'], refreshedSource(root, refresh(root)));
      expect(r.inputs).toEqual([{ path: 'src/a.ts', state: 'deleted', inGraph: false }]);
      expect(r.specs.map((s) => [s.path, s.reasons])).toEqual([
        ['src/b.spec.ts', [{ kind: 'imports-changed', via: 'src/a.ts', distance: 2, viaCount: 1, historicalEdges: true }]],
      ]);
      expect(codes(r)).toEqual([]);
      expect(r.verdict).toBe('pass');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.16: two connected files deleted together are walked in one pass; a deletion older than both retained generations is named', async () => {
    const root = project({
      'src/z.ts': 'export const z = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/a2.ts': "import { a } from './a';\nexport const a2 = a;\n",
      'src/b.ts': "import { a2 } from './a2';\nexport const b = a2;\n",
      'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
      'src/keep.ts': 'export const k = 1;\n',
    });
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/z.ts'));
      refresh(root); // generation without z
      unlinkSync(join(root, 'src/a.ts'));
      unlinkSync(join(root, 'src/a2.ts'));
      const second = refresh(root); // previous generation still has a and a2, not z
      const r = await analyze(root, ['src/a.ts', 'src/a2.ts', 'src/z.ts'], refreshedSource(root, second));
      expect(r.specs.map((s) => [s.path, s.reasons[0]!.via, s.reasons[0]!.distance, s.reasons[0]!.historicalEdges])).toEqual([
        ['src/b.spec.ts', 'src/a2.ts', 2, true],
      ]);
      const unavailable = r.completeness.reasons.filter((c) => c.code === 'deleted-file-history-unavailable');
      expect(unavailable.length).toBe(1);
      expect(unavailable[0]!.detail).toContain('src/z.ts');
      expect(r.completeness.status).toBe('partial');
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.14: a deleted input, store already refreshed past it: partial, deleted-file-history-unavailable naming it', async () => {
    const root = project({ ...chain(), 'src/other.ts': 'export const o = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/a.ts'));
      refresh(root);
      write(root, 'src/other.ts', 'export const o = 2;\n');
      const second = refresh(root);
      const r = await analyze(root, ['src/a.ts'], refreshedSource(root, second));
      expect(r.completeness.reasons.map((c) => [c.code, c.detail.startsWith('src/a.ts')])).toEqual([
        ['deleted-file-history-unavailable', true],
      ]);
      // The importers still hold an unresolved import naming the file: the specs are found from them.
      expect(r.specs.map((s) => s.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
      expect(r.completeness.status).toBe('partial');
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 test impact: the analysis context (AD-3′, V12.12, V12.13)', () => {
  const base = (): Record<string, string> => ({
    ...chain(),
    'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@x/*': ['src/*'] } } }),
    'src/other.ts': 'export const o = 1;\n',
  });

  async function during(act: (root: string) => void): Promise<ITestImpact> {
    const root = project(base());
    try {
      buildFullIndex({ projectRoot: root });
      return await analyze(root, ['src/a.ts'], mutating(sourceOf(root), () => act(root)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('(a) an unrelated file starts importing an input: partial, changed-during-analysis', async () => {
    const r = await during((root) => write(root, 'src/fresh.ts', "import { a } from './a';\nexport const f = a;\n"));
    expect(codes(r)).toEqual(['changed-during-analysis']);
    expect(r.completeness.status).toBe('partial');
    expect(r.verdict).toBe('not-verified');
  });

  test('(b) an intermediate file changes: partial, changed-during-analysis', async () => {
    const r = await during((root) => write(root, 'src/b.ts', "import { a } from './a';\nexport const b = a + 1;\n"));
    expect(codes(r)).toEqual(['changed-during-analysis']);
    expect(r.completeness.reasons[0]!.detail).toContain('src/b.ts');
  });

  test('(c) a test file is added: partial, changed-during-analysis', async () => {
    const r = await during((root) => write(root, 'src/new.spec.ts', 'export {};\n'));
    expect(codes(r)).toEqual(['changed-during-analysis']);
  });

  test('(d) a reached file is deleted: partial, changed-during-analysis', async () => {
    const r = await during((root) => unlinkSync(join(root, 'src/c.ts')));
    expect(codes(r)).toEqual(['changed-during-analysis']);
    expect(r.completeness.status).toBe('partial');
  });

  test('(e) tsconfig.base.json changes an alias: NOT VERIFIED, graph-inputs-changed', async () => {
    const r = await during((root) =>
      write(root, 'tsconfig.base.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@y/*': ['src/*'] } } })),
    );
    expect(codes(r)).toContain('graph-inputs-changed');
    expect(r.verdict).toBe('not-verified');
    expect(r.completeness.status).toBe('none');
  });

  test('(f) a project.json changes: NOT VERIFIED, graph-inputs-changed', async () => {
    const root = project({ ...base(), 'src/project.json': JSON.stringify({ name: 'src' }) });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(
        root,
        ['src/a.ts'],
        mutating(sourceOf(root), () => write(root, 'src/project.json', JSON.stringify({ name: 'renamed' }))),
      );
      expect(codes(r)).toContain('graph-inputs-changed');
      expect(r.verdict).toBe('not-verified');
      expect(r.completeness.reasons.find((c) => c.code === 'graph-inputs-changed')!.detail).toContain('src/project.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.13: a change to a file that reaches nothing of the closure: the result stands', async () => {
    const r = await during((root) => write(root, 'src/other.ts', 'export const o = 2;\n'));
    expect(r.completeness).toEqual({ status: 'complete', reasons: [] });
    expect(r.verdict).toBe('pass');
    expect(r.specs.length).toBe(2);
  });

  test('a new file that imports something else only: the result stands', async () => {
    const r = await during((root) => write(root, 'src/fresh2.ts', "import { o } from './other';\nexport const f = o;\n"));
    expect(r.verdict).toBe('pass');
  });
});

describe('alpha.33 test impact: the second observation is stat-only', () => {
  const ageSources = (root: string): void => {
    const old = new Date(Date.now() - 3_600_000);
    for (const f of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/b.spec.ts', 'src/c.spec.ts']) utimesSync(join(root, f), old, old);
  };

  test('a file inside the index clock tick is hashed even when its stat matches (the racy window), and is no change', () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const obs = sourceOf(root).observe(['src/a.ts']);
      const hash = spyOn(nodeCrypto, 'createHash');
      const out = obs.finish({ projectDirs: ['src'] });
      const hashes = hash.mock.calls.length;
      hash.mockRestore();
      expect(out).toEqual({ configuration: [], changes: [] });
      expect(hashes).toBeGreaterThanOrEqual(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('with nothing changed and the files older than the index it reads and hashes no source file', () => {
    const root = project(chain());
    try {
      ageSources(root);
      buildFullIndex({ projectRoot: root });
      const source = sourceOf(root);
      const obs = source.observe(['src/a.ts']);
      const read = spyOn(nodeFs, 'readFileSync');
      const hash = spyOn(nodeCrypto, 'createHash');
      const out = obs.finish({ projectDirs: ['src'] });
      // The configuration files are fingerprinted by WP1's rule (stat, then hash on doubt); no source file is.
      const sourceReads = read.mock.calls.filter((c) => /\.(ts|tsx|js)$/.test(String(c[0])));
      read.mockRestore();
      const hashes = hash.mock.calls.length;
      hash.mockRestore();
      expect(out).toEqual({ configuration: [], changes: [] });
      expect(sourceReads).toEqual([]);
      expect(hashes).toBeLessThanOrEqual(3); // at most the watched configuration files
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a change is seen by its stat alone (same size)', () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const obs = sourceOf(root).observe(['src/a.ts']);
      write(root, 'src/a.ts', 'export const a = 2;\n');
      expect(obs.finish({ projectDirs: ['src'] }).changes.map((c) => [c.path, c.state])).toEqual([['src/a.ts', 'modified']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 WP4 review fixes', () => {
  const refreshRead = (root: string): ReturnType<typeof refreshGraphIndex> =>
    refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', keepSnapshot: true });

  test('B1: an importer that gained the import of a deleted input after the history generation is not missed', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
      'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
      'src/c.ts': 'export const c = 1;\n',
      'src/c.spec.ts': "import { c } from './c';\nvoid c;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 30));
      write(root, 'src/c.ts', "import { a } from './a';\nexport const c = a;\n");
      unlinkSync(join(root, 'src/a.ts'));
      const r = refreshRead(root);
      const source = createTestImpactGraphSource({ projectRoot: root, api: new GraphQueryApi(r.snapshot!), index: { state: 'refreshed', behind: 0, lastIndexedAt: null } });
      const t = await analyze(root, ['src/a.ts'], source);
      expect(t.specs.map((x) => x.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
      expect(t.specs[1]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/a.ts', distance: 2, viaCount: 1, historicalEdges: true }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N6: a deleted file that shadowed an input (foo.ts over foo/index.ts) and had importers is changed-during-analysis', async () => {
    const root = project({
      'src/foo/index.ts': 'export const f = 1;\n',
      'src/foo.ts': 'export const f = 2;\n',
      'src/user.ts': "import { f } from './foo';\nexport const u = f;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/foo/index.ts'], mutating(sourceOf(root), () => unlinkSync(join(root, 'src/foo.ts'))));
      expect(codes(r)).toEqual(['changed-during-analysis']);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N7: an input outside the root (.., absolute, symlink escape) is refused by name; a symlinked sibling spec is not listed', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'shrk-a33-outside-'));
    const root = project({ 'src/s.ts': 'export const s = 1;\n' });
    try {
      writeFileSync(join(outside, 'secret.ts'), 'export const x = 1;\n');
      writeFileSync(join(outside, 'secret.spec.ts'), 'export {};\n');
      symlinkSync(outside, join(root, 'esc'));
      symlinkSync(join(outside, 'secret.spec.ts'), join(root, 'src/s.spec.ts'));
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['../x.ts', join(outside, 'secret.ts'), 'esc/secret.ts', 'src/s.ts'], sourceOf(root));
      expect(r.completeness.reasons.filter((c) => c.code === 'input-outside-workspace').length).toBe(3);
      expect(r.inputs.map((i) => i.path)).toEqual(['src/s.ts']);
      expect(r.specs).toEqual([]);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('N8: a fractional maxDepth reports what is used; a snapshot with no generation is not current', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root), 0.5);
      expect(r.analysis.maxDepth).toBeNull();
      expect(r.specs.length).toBe(2);
      const api = GraphQueryApi.fromStore(root);
      const noGen = new GraphQueryApi({ ...api.snapshot(), generation: undefined });
      const src = createTestImpactGraphSource({ projectRoot: root, api: noGen, index: CURRENT });
      expect(src.index.state).toBe('stale');
      expect((await analyze(root, ['src/a.ts'], src)).verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N8: a changed file whose imports cannot be read fails closed', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(
        root,
        ['src/a.ts'],
        mutating(sourceOf(root), () => {
          write(root, 'src/unreadable.ts', "import './a';\n");
          chmodSync(join(root, 'src/unreadable.ts'), 0o000);
        }),
      );
      chmodSync(join(root, 'src/unreadable.ts'), 0o644);
      // Running as root reads the file anyway; then it imports an input and is partial for that reason.
      expect(codes(r)).toEqual(['changed-during-analysis']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N3: a deadline already past makes the second observation analysis-timed-out, NOT VERIFIED', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const src = createTestImpactGraphSource({ projectRoot: root, api: GraphQueryApi.fromStore(root), index: CURRENT, deadline: Date.now() - 1 });
      const r = await analyze(root, ['src/a.ts'], src);
      expect(codes(r)).toContain('analysis-timed-out');
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N3: thousands of inputs are linear in the unresolved edges (a lookup by stem, not a scan per input)', async () => {
    const files: Record<string, string> = { 'src/user.ts': "import './missing';\n" };
    for (let i = 0; i < 40; i += 1) files[`src/u${i}.ts`] = `import './gone${i}';\n`;
    const root = project(files);
    try {
      buildFullIndex({ projectRoot: root });
      const inputs: string[] = [];
      for (let i = 0; i < 4000; i += 1) inputs.push(`src/in${i}.ts`);
      const t0 = Date.now();
      const r = await analyze(root, inputs, sourceOf(root));
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(r.inputs.length).toBe(4000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N3: a symlink to the own directory is not followed (no phantom files)', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    try {
      symlinkSync('.', join(root, 'src/self1'));
      symlinkSync('..', join(root, 'src/up'));
      const seen: string[] = [];
      walkGraphSources(root, {}, (_a, rel) => seen.push(rel));
      expect(seen.sort()).toEqual(['src/a.ts', 'src/b.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N1: a configuration file changed with the same size and a restored mtime is found (stat, then hash on doubt)', async () => {
    const root = project({ ...chain(), 'src/project.json': JSON.stringify({ name: 'aaaa' }) });
    try {
      buildFullIndex({ projectRoot: root });
      const before = statSync(join(root, 'src/project.json'));
      const r = await analyze(
        root,
        ['src/a.ts'],
        mutating(sourceOf(root), () => {
          writeFileSync(join(root, 'src/project.json'), JSON.stringify({ name: 'bbbb' }));
          utimesSync(join(root, 'src/project.json'), before.atime, before.mtime);
        }),
      );
      expect(codes(r)).toContain('graph-inputs-changed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 WP4 correctness-review fixes', () => {
  const refreshRead = (root: string): ReturnType<typeof refreshGraphIndex> =>
    refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', keepSnapshot: true });
  const refreshedSource = (root: string): ITestImpactGraphSource => {
    const r = refreshRead(root);
    return createTestImpactGraphSource({ projectRoot: root, api: new GraphQueryApi(r.snapshot!), index: { state: 'refreshed', behind: 0, lastIndexedAt: null } });
  };

  // F1: a live and a deleted input tie; each root counts once.
  async function tie(live: string, deleted: string): Promise<ITestImpact> {
    const root = project({
      [live]: 'export const a = 1;\n',
      [deleted]: 'export const d = 1;\n',
      'src/m.ts': `import { a } from './${live.slice(4, -3)}';\nimport { d } from './${deleted.slice(4, -3)}';\nexport const m = a + d;\n`,
      'src/m.spec.ts': "import { m } from './m';\nvoid m;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 30));
      write(root, 'src/m.ts', `import { a } from './${live.slice(4, -3)}';\nexport const m = a;\n`);
      unlinkSync(join(root, deleted));
      return await analyze(root, [live, deleted], refreshedSource(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('F1: a live and a deleted input tie at the same distance: viaCount 2 (not 3), via the smaller path, not historical', async () => {
    const t = await tie('src/a.ts', 'src/d.ts');
    expect(t.specs.map((x) => [x.path, x.reasons])).toEqual([
      ['src/m.spec.ts', [{ kind: 'imports-changed', via: 'src/a.ts', distance: 2, viaCount: 2 }]],
    ]);
  });

  test('F1: the tie picks the smaller via when the deleted input sorts first', async () => {
    const t = await tie('src/z.ts', 'src/d.ts');
    expect(t.specs[0]!.reasons).toEqual([{ kind: 'imports-changed', via: 'src/d.ts', distance: 2, viaCount: 2 }]);
  });

  test('F1: two deleted inputs tie at a downstream spec: viaCount 2 (one per root), via the smaller, historical', async () => {
    const root = project({
      'src/d1.ts': 'export const d1 = 1;\n',
      'src/d2.ts': 'export const d2 = 2;\n',
      'src/m.ts': "import { d1 } from './d1';\nimport { d2 } from './d2';\nexport const m = d1 + d2;\n",
      'src/n.spec.ts': "import { m } from './m';\nvoid m;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 30));
      write(root, 'src/m.ts', 'export const m = 3;\n');
      unlinkSync(join(root, 'src/d1.ts'));
      unlinkSync(join(root, 'src/d2.ts'));
      const r = await analyze(root, ['src/d1.ts', 'src/d2.ts'], refreshedSource(root));
      expect(r.specs.map((x) => [x.path, x.reasons])).toEqual([
        ['src/n.spec.ts', [{ kind: 'imports-changed', via: 'src/d1.ts', distance: 2, viaCount: 2, historicalEdges: true }]],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a file reached by both the non-spec walk and the spec walk at one distance sums the two roots', async () => {
    const root = project({
      'src/x.ts': 'export const x = 1;\n',
      'src/s.spec.ts': 'export const s = 1;\n',
      'src/f.spec.ts': "import { x } from './x';\nimport { s } from './s.spec';\nvoid x; void s;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/x.ts', 'src/s.spec.ts'], sourceOf(root));
      const f = r.specs.find((x) => x.path === 'src/f.spec.ts')!;
      expect(f.reasons).toEqual([{ kind: 'imports-changed', via: 'src/s.spec.ts', distance: 1, viaCount: 2 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('F2: an input that looks like a test but is not tagged one is an unclassified candidate: partial, not a pass', async () => {
    const root = project({ 'src/t.unit-spec.ts': 'export {};\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/t.unit-spec.ts'], sourceOf(root));
      expect(r.unclassifiedTestCandidates.map((u) => [u.path, u.distance])).toEqual([['src/t.unit-spec.ts', 0]]);
      expect(r.completeness.status).toBe('partial');
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('F4: a changed spec that imports another input carries changed and imports-changed', async () => {
    const root = project({
      'src/x.ts': 'export const x = 1;\n',
      'src/x.spec.ts': "import { x } from './x';\nvoid x;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/x.ts', 'src/x.spec.ts'], sourceOf(root));
      expect(r.specs[0]!.reasons.map((x) => x.kind)).toEqual(['changed', 'sibling', 'imports-changed']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a live root that the history walk reaches is not added as a reach (the rootSet skip in the deletion branch)', async () => {
    const root = project({
      'src/d.ts': 'export const d = 1;\n',
      'src/a.spec.ts': "import { d } from './d';\nvoid d;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 30));
      write(root, 'src/a.spec.ts', 'export {};\n');
      unlinkSync(join(root, 'src/d.ts'));
      const r = await analyze(root, ['src/a.spec.ts', 'src/d.ts'], refreshedSource(root));
      expect(r.specs.map((x) => [x.path, x.reasons.map((y) => y.kind)])).toEqual([['src/a.spec.ts', ['changed']]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('the continuation from the previous generation respects maxDepth', () => {
    const files = (): Record<string, string> => ({
      'src/d.ts': 'export const d = 1;\n',
      'src/b.ts': "import { d } from './d';\nexport const b = d;\n",
      'src/c.ts': "import { b } from './b';\nexport const c = b;\n",
      'src/c.spec.ts': "import { c } from './c';\nvoid c;\n",
    });
    test('depth 3 reaches the spec (distance 3); depth 2 stops short and says so, naming both generations', async () => {
      const root = project(files());
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/d.ts'));
        const src = refreshedSource(root);
        const three = await analyze(root, ['src/d.ts'], src, 3);
        expect(three.specs.map((x) => [x.path, x.reasons[0]!.distance])).toEqual([['src/c.spec.ts', 3]]);
        const two = await analyze(root, ['src/d.ts'], src, 2);
        expect(two.specs).toEqual([]);
        expect(codes(two)).toContain('depth-limit');
        const one = await analyze(root, ['src/d.ts'], src, 1);
        expect(one.completeness.reasons.find((c) => c.code === 'depth-limit')!.detail).toMatch(/previous generation/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  test('AD-6 (WP5c, §26.3): helpers under __tests__ and __mocks__ are test support, not expected specs; the walk goes through them', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/__tests__/helper.ts': "import { a } from '../a';\nexport const h = a;\n",
      'src/__mocks__/mock.ts': "import { a } from '../a';\nexport const m = a;\n",
      'src/plain.ts': "import { a } from './a';\nexport const p = a;\n",
      'src/uses.spec.ts': "import { h } from './__tests__/helper';\nvoid h;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.specs.map((x) => x.path)).toEqual(['src/uses.spec.ts']);
      expect(r.testSupport).toEqual(['src/__mocks__/mock.ts', 'src/__tests__/helper.ts']);
      // A changed helper is support too, and its importer spec is still selected.
      const changed = await analyze(root, ['src/__tests__/helper.ts'], sourceOf(root));
      expect(changed.specs.map((x) => x.path)).toEqual(['src/uses.spec.ts']);
      expect(changed.testSupport).toEqual(['src/__tests__/helper.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('WP5c B1: a non-TypeScript test stays a spec (Python, Go); only a TS/JS helper under __tests__ is support', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'tests/test_a.py': 'def test_a():\n    pass\n',
      'pkg/a_test.go': 'package pkg\n',
      'src/__tests__/helper.ts': "import { a } from '../a';\nexport const h = a;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const py = await analyze(root, ['tests/test_a.py'], sourceOf(root));
      expect(py.specs.map((x) => x.path)).toEqual(['tests/test_a.py']);
      expect(py.testSupport).toEqual([]);
      const go = await analyze(root, ['pkg/a_test.go'], sourceOf(root));
      expect(go.specs.map((x) => x.path)).toEqual(['pkg/a_test.go']);
      const helper = await analyze(root, ['src/__tests__/helper.ts'], sourceOf(root));
      expect(helper.specs).toEqual([]);
      expect(helper.testSupport).toEqual(['src/__tests__/helper.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('WP5c G01/G03: a .test. file under __tests__ stays a spec; a non-TS/JS file under __tests__ is never support', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/__tests__/foo.test.ts': "import { a } from '../a';\nvoid a;\n",
      'src/__tests__/helper.py': 'x = 1\n',
      'src/__tests__/data.json': '{}\n',
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.specs.map((x) => x.path)).toEqual(['src/__tests__/foo.test.ts']);
      const py = await analyze(root, ['src/__tests__/helper.py', 'src/__tests__/data.json'], sourceOf(root));
      expect(py.testSupport).toEqual([]);
      // A tagged non-TS/JS file is never support: it stays a spec.
      expect(py.specs.map((x) => x.path)).toContain('src/__tests__/data.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('configuration above a file first reached during the walk, written after the analysis began, is graph-inputs-changed', async () => {
    const root = project({
      'src/a.ts': 'export const a = 1;\n',
      'src/lib/b.ts': "import { a } from '../a';\nexport const b = a;\n",
      'src/lib/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], mutating(sourceOf(root), () => write(root, 'src/lib/project.json', JSON.stringify({ name: 'late' }))));
      expect(codes(r)).toContain('graph-inputs-changed');
      expect(r.completeness.reasons.find((c) => c.code === 'graph-inputs-changed')!.detail).toContain('src/lib/project.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a planned target that does not exist yet is input-not-in-graph, never "deleted in neither generation"', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = analyzeTestImpact(inspection, { files: ['src/planned.ts'], graph: sourceOf(root), planned: ['src/planned.ts'] });
      expect(codes(r)).toEqual(['input-not-in-graph']);
      expect(r.inputs).toEqual([{ path: 'src/planned.ts', state: 'added', inGraph: false }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 WP4 symlinks', () => {
  test('mutual sibling links do not multiply into phantom files', () => {
    const root = project({ 'a/x.ts': 'export const x = 1;\n', 'b/y.ts': 'export const y = 1;\n' });
    try {
      symlinkSync('../b', join(root, 'a/l1'));
      symlinkSync('../b', join(root, 'a/l2'));
      symlinkSync('../a', join(root, 'b/l1'));
      symlinkSync('../a', join(root, 'b/l2'));
      const seen: string[] = [];
      const t0 = Date.now();
      walkGraphSources(root, {}, (_a, rel) => seen.push(rel));
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(seen.length).toBeLessThan(20);
      expect(seen).toContain('a/x.ts');
      expect(seen).toContain('b/y.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a directory with a real path in the tree is listed once, under that path, whatever the walk order', () => {
    // `a/link` sorts and walks before `z/real`: the link is deferred, so `z/real` is listed by its real path only.
    const root = project({ 'z/real/f.ts': 'export const f = 1;\n', 'a/keep.ts': 'export const k = 1;\n' });
    try {
      symlinkSync('../z/real', join(root, 'a/link'));
      const seen: string[] = [];
      walkGraphSources(root, {}, (_a, rel) => seen.push(rel));
      expect(seen.filter((p) => p.endsWith('f.ts'))).toEqual(['z/real/f.ts']);
      expect(seen).toContain('a/keep.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a link to a directory outside the real tree is still walked (under the link path)', () => {
    const outside = mkdtempSync(join(tmpdir(), 'shrk-a33-linked-'));
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      writeFileSync(join(outside, 'o.ts'), 'export const o = 1;\n');
      symlinkSync(outside, join(root, 'vendored'));
      const seen: string[] = [];
      walkGraphSources(root, {}, (_a, rel) => seen.push(rel));
      expect(seen).toContain('vendored/o.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a spec reached through a symlinked directory that leaves the root is not selected, by a named reason', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'shrk-a33-ext-'));
    const root = project({ 'src/a.ts': 'export const a = 1;\n', 'src/in.spec.ts': "import { a } from './a';\nvoid a;\n" });
    try {
      writeFileSync(join(outside, 'ext.spec.ts'), "import { a } from '../src/a';\nvoid a;\n");
      symlinkSync(outside, join(root, 'linkdir'));
      buildFullIndex({ projectRoot: root });
      const r = await analyze(root, ['src/a.ts'], sourceOf(root));
      expect(r.specs.map((x) => x.path)).toEqual(['src/in.spec.ts']);
      expect(codes(r)).toEqual(['spec-outside-workspace']);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 test impact: touched files', () => {
  test('a file touched before the analysis (equal bytes, new times) is no change; one changed during it is', () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      const p = join(root, 'src/c.ts');
      utimesSync(p, new Date(), new Date(Date.now() + 5000));
      const obs = sourceOf(root).observe(['src/a.ts']);
      expect(obs.finish({ projectDirs: ['src'] }).changes).toEqual([]);
      write(root, 'src/c.ts', 'export const c = 99;\n');
      expect(obs.finish({ projectDirs: ['src'] }).changes.map((c) => [c.path, c.state])).toEqual([['src/c.ts', 'modified']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 test impact: the read-only (MCP) path', () => {
  function treeOf(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        out.push(`${p}:${statSync(p).mtimeMs}:${e.isDirectory() ? 'd' : statSync(p).size}`);
        if (e.isDirectory()) walk(p);
      }
    };
    walk(dir);
    return out.sort();
  }

  test('on a drifted store it answers NOT VERIFIED and writes nothing under .sharkcraft/', async () => {
    const root = project(chain());
    try {
      buildFullIndex({ projectRoot: root });
      write(root, 'src/a.ts', 'export const a = 2;\n');
      write(root, 'src/newcomer.ts', 'export const n = 1;\n');
      const before = treeOf(join(root, '.sharkcraft'));
      const inspection: ISharkcraftInspection = await inspectSharkcraft({ cwd: root });
      const r = analyzeTestImpactReadOnly(inspection, { files: ['src/a.ts'] });
      expect(r.index.state).toBe('stale');
      expect(r.index.behind).toBe(2);
      expect(r.verdict).toBe('not-verified');
      expect(codes(r)).toContain('index-not-current');
      expect(r.specs.map((s) => s.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
      expect(treeOf(join(root, '.sharkcraft'))).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('on a current store it passes; with no index it reports missing', async () => {
    const root = project(chain());
    try {
      const inspection = await inspectSharkcraft({ cwd: root });
      const none = analyzeTestImpactReadOnly(inspection, { files: ['src/a.ts'] });
      expect(none.index.state).toBe('missing');
      expect(none.analysis.method).toBe('file-name');
      expect(openTestImpactGraphReadOnly(root).kind).toBe('unusable');
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      expect(store.exists()).toBe(true);
      const ok = analyzeTestImpactReadOnly(inspection, { files: ['src/a.ts'] });
      expect(ok.index.state).toBe('current');
      expect(ok.verdict).toBe('pass');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
