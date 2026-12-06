import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { buildGraphInMemory } from '../indexer/graph-build.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';
import { GraphStore } from '../store/graph-store.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';

/**
 * alpha.33 WP1 — incremental refresh against a full build of the same tree
 * (V1.1, V1.2, V12.14, W1, W2, §21.3): after every drift the published
 * generation must equal a full build row for row (nodes, edges, file
 * fingerprints).
 */

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-eq-'));
  write(root, {
    'package.json': JSON.stringify({ name: 'demo', private: true }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['libs/*/src/index.ts'] } } }),
    ...files,
  });
  return root;
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

function refresh(root: string): ReturnType<typeof refreshGraphIndex> {
  return refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' });
}

/** Rows of a snapshot that differ from a full in-memory build of the same tree. */
function diffAgainstFull(root: string): string[] {
  const published = new GraphStore(root).loadSnapshot();
  const full = buildGraphInMemory(root);
  const out: string[] = [];
  const cmp = (kind: string, a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): void => {
    for (const [id, row] of a) {
      if (!b.has(id)) out.push(`${kind} only incremental: ${JSON.stringify(row)}`);
      else if (JSON.stringify(row) !== JSON.stringify(b.get(id))) {
        out.push(`${kind} differs: ${JSON.stringify(row)} != ${JSON.stringify(b.get(id))}`);
      }
    }
    for (const [id, row] of b) if (!a.has(id)) out.push(`${kind} only full: ${JSON.stringify(row)}`);
  };
  cmp('node', published.nodes, full.nodes);
  cmp('edge', published.edges, full.edges);
  cmp('file', published.files, full.files);
  return out;
}

function importEdge(snap: IGraphSnapshot, from: string, to: string) {
  return [...snap.edges.values()].find((e) => e.kind === EdgeKind.ImportsFile && e.from === `file:${from}` && e.to === to);
}

describe('alpha.33 incremental ≡ full build', () => {
  test('V1.1: an added, a modified, a deleted and a renamed file', () => {
    const root = project({
      'src/a.ts': "import { b } from './b';\nexport const a = b + 1;\n",
      'src/b.ts': 'export const b = 1;\n',
      'src/c.ts': "import { a } from './a';\nexport const c = a;\n",
      'src/old.ts': "export function moved() { return 1; }\n",
      'src/user.ts': "import { moved } from './old';\nexport const u = moved();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/b.ts': 'export const b = 2;\nexport const extra = 3;\n', 'src/d.ts': "import { c } from './c';\nexport const d = c;\n" });
      unlinkSync(join(root, 'src/c.ts'));
      renameSync(join(root, 'src/old.ts'), join(root, 'src/new.ts'));
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V1.2: a deleted file an unchanged file imports — both record it unresolved', () => {
    const root = project({
      'src/dep.ts': 'export const dep = 1;\n',
      'src/keep.ts': "import { dep } from './dep';\nexport const k = dep;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/dep.ts'));
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      const snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/keep.ts', 'unresolved:./dep')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W1: an asset import in a re-indexed file is recorded as an asset by both paths', () => {
    const root = project({
      'src/data.json': '{"x":1}\n',
      'src/use.ts': "import data from './data.json';\nexport const x = data;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/use.ts': "import data from './data.json';\nexport const x = data;\nexport const y = 2;\n" });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      const snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/use.ts', 'asset:./data.json')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W1: an asset added later turns an unresolved import into an asset import (re-checked every refresh)', () => {
    const root = project({ 'src/use.ts': "import cfg from './cfg.json';\nexport const c = cfg;\n", 'src/other.ts': 'export const o = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/cfg.json': '{}\n', 'src/other.ts': 'export const o = 2;\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W2: several statements on one edge — a value import is never type-only; the representative is the strongest coupling', () => {
    const root = project({
      'src/a.ts': 'export interface A { x: number }\nexport const b = 1;\n',
      'src/use.ts': [
        "import type { A } from './a';",
        "import { b } from './a';",
        "export const lazy = () => import('./a');",
        'export const v: A = { x: b };',
        '',
      ].join('\n'),
      'src/lazy.ts': "export const l = () => import('./a');\nimport type { A } from './a';\nexport type T = A;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const snap = new GraphStore(root).loadSnapshot();
      const use = importEdge(snap, 'src/use.ts', 'file:src/a.ts')!;
      expect(use.data?.['typeOnly']).toBe(false);
      expect(use.data?.['importKind']).toBe('static');
      expect(use.data?.['line']).toBe(2);
      // Only a dynamic value import and a type-only static import: still a
      // runtime dependency, and the representative is the value import.
      const lazy = importEdge(snap, 'src/lazy.ts', 'file:src/a.ts')!;
      expect(lazy.data?.['typeOnly']).toBe(false);
      expect(lazy.data?.['importKind']).toBe('dynamic');
      // Incremental path, same tree: identical rows.
      write(root, { 'src/use.ts': "import { b } from './a';\nimport type { A } from './a';\nexport const lazy = () => import('./a');\nexport const v: A = { x: b };\n" });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W2: a name declared locally and exported is exported, with its declaration kind and line', () => {
    const root = project({ 'src/m.ts': 'const modal = () => 1;\nexport const other = 2;\n\nexport { modal };\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const snap = new GraphStore(root).loadSnapshot();
      const sym = snap.nodes.get('symbol:src/m.ts#modal')!;
      expect(sym.data?.['isExported']).toBe(true);
      expect(sym.data?.['visibility']).toBe('export');
      expect(sym.line).toBe(1);
      const decl = [...snap.edges.values()].find((e) => e.kind === EdgeKind.DeclaresSymbol && e.to === 'symbol:src/m.ts#modal')!;
      expect(decl.data?.['visibility']).toBe('export');
      expect(decl.data?.['line']).toBe(1);
      write(root, { 'src/m.ts': 'const modal = () => 1;\nexport const other = 3;\n\nexport { modal };\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W2: two specifiers resolving to one file are both kept, so a barrel re-export through either resolves', () => {
    const root = project({
      'src/impl.ts': 'export function real() { return 1; }\n',
      'src/barrel.ts': "import { real as r } from './impl';\nexport * from './impl.js';\nexport const touch = r;\n",
      'src/consumer.ts': "import { real } from './barrel';\nexport const c = real();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const snap = new GraphStore(root).loadSnapshot();
      const e = importEdge(snap, 'src/barrel.ts', 'file:src/impl.ts')!;
      expect(e.data?.['specifiers']).toEqual(['./impl', './impl.js']);
      const call = [...snap.edges.values()].find((x) => x.kind === EdgeKind.CallsSymbol && x.from === 'file:src/consumer.ts');
      expect(call?.to).toBe('symbol:src/impl.ts#real');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('§21.3: an added file shadowing a directory index, and a deletion handing the import back', () => {
    const root = project({
      'src/foo/index.ts': 'export const fromIndex = 1;\n',
      'src/use.ts': "import { fromIndex } from './foo';\nexport const u = fromIndex;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/foo.ts': 'export const fromIndex = 2;\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      let snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/use.ts', 'file:src/foo.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
      unlinkSync(join(root, 'src/foo.ts'));
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/use.ts', 'file:src/foo/index.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('§21.3: a candidate earlier in the extension order, and a .js specifier gaining its TypeScript source', () => {
    const root = project({
      'src/x.tsx': 'export const x = 1;\n',
      'src/y.js': 'export const y = 1;\n',
      'src/use.ts': "import { x } from './x';\nimport { y } from './y.js';\nexport const u = x + y;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/x.ts': 'export const x = 2;\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(importEdge(new GraphStore(root).loadSnapshot(), 'src/use.ts', 'file:src/x.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
      unlinkSync(join(root, 'src/y.js'));
      write(root, { 'src/y.ts': 'export const y = 2;\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(importEdge(new GraphStore(root).loadSnapshot(), 'src/use.ts', 'file:src/y.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.14: an added file that resolves a previously unresolved import; an alias target added', () => {
    const root = project({
      'src/use.ts': "import { later } from './later';\nimport { lib } from '@lib/core';\nexport const u = later + lib;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      let snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/use.ts', 'unresolved:./later')).toBeDefined();
      write(root, { 'src/later.ts': 'export const later = 1;\n', 'libs/core/src/index.ts': 'export const lib = 1;\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      snap = new GraphStore(root).loadSnapshot();
      expect(importEdge(snap, 'src/use.ts', 'file:src/later.ts')).toBeDefined();
      expect(importEdge(snap, 'src/use.ts', 'file:libs/core/src/index.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.14: three mutually importing files deleted together', () => {
    const root = project({
      'src/p.ts': "import { q } from './q';\nexport const p = () => q();\n",
      'src/q.ts': "import { r } from './r';\nexport const q = () => r();\n",
      'src/r.ts': "import { p } from './p';\nexport const r = () => p();\n",
      'src/outside.ts': "import { p } from './p';\nexport const o = p;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      for (const f of ['p', 'q', 'r']) unlinkSync(join(root, `src/${f}.ts`));
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.14: an alias target changed in tsconfig — the full-rebuild path, equal stores', () => {
    const root = project({
      'libs/one/src/index.ts': 'export const v = 1;\n',
      'libs/two/src/index.ts': 'export const v = 2;\n',
      'src/use.ts': "import { v } from '@lib/one';\nexport const u = v;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/one': ['libs/two/src/index.ts'], '@lib/*': ['libs/*/src/index.ts'] } } }) });
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Rebuilt);
      expect(importEdge(new GraphStore(root).loadSnapshot(), 'src/use.ts', 'file:libs/two/src/index.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.14: a package.json entry changed — the full-rebuild path, equal stores', () => {
    const root = project({
      'package.json': JSON.stringify({ name: 'demo', private: true, workspaces: ['packages/*'] }),
      'packages/p/package.json': JSON.stringify({ name: '@demo/p', main: 'src/a.ts' }),
      'packages/p/src/a.ts': 'export const a = 1;\n',
      'packages/p/src/b.ts': 'export const a = 2;\n',
      'src/use.ts': "import { a } from '@demo/p';\nexport const u = a;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'packages/p/package.json': JSON.stringify({ name: '@demo/p', main: 'src/b.ts' }) });
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Rebuilt);
      expect(importEdge(new GraphStore(root).loadSnapshot(), 'src/use.ts', 'file:packages/p/src/b.ts')).toBeDefined();
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('barrel chain: a symbol renamed behind a barrel re-stitches the consumers that reached it through the barrel', () => {
    const root = project({
      'src/lib/impl.ts': 'export function helper() { return 1; }\n',
      'src/lib/index.ts': "export * from './impl';\n",
      'src/app/consumer.ts': "import { helper } from '../lib';\nexport const c = helper();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      let snap = new GraphStore(root).loadSnapshot();
      const callOf = (s: IGraphSnapshot) =>
        [...s.edges.values()].filter((e) => e.kind === EdgeKind.CallsSymbol && e.from === 'file:src/app/consumer.ts').map((e) => e.to);
      expect(callOf(snap)).toEqual(['symbol:src/lib/impl.ts#helper']);
      write(root, { 'src/lib/impl.ts': 'export function renamed() { return 1; }\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      snap = new GraphStore(root).loadSnapshot();
      expect(callOf(snap)).toEqual(['symbol:src/lib/index.ts#helper']);
      expect(diffAgainstFull(root)).toEqual([]);
      write(root, { 'src/lib/impl.ts': 'export function renamed() { return 1; }\nexport function helper() { return 2; }\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(callOf(new GraphStore(root).loadSnapshot())).toEqual(['symbol:src/lib/impl.ts#helper']);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a default export renamed re-stitches its default importers', () => {
    const root = project({
      'src/d.ts': 'export default function first() { return 1; }\n',
      'src/use.ts': "import thing from './d';\nexport const u = thing();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/d.ts': 'export default function second() { return 1; }\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a body-only edit re-stitches nobody and still equals a full build', () => {
    const root = project({
      'src/core.ts': 'export function core() { return 1; }\n',
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`src/u${i}.ts`, `import { core } from './core';\nexport const u${i} = core();\n`]),
      ),
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/core.ts': 'export function core() { return 2 + 2; }\n' });
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Refreshed);
      expect(r.updated).toEqual(['src/core.ts']);
      expect(r.restitched).toEqual([]);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test('re-target: a file deleted behind a barrel with many consumers re-reads no consumer and equals a full build', () => {
    const consumers: Record<string, string> = {};
    for (let i = 0; i < 30; i += 1) {
      consumers[`src/app/c${i}.ts`] = `import { gone, kept } from '../lib';\nexport const v${i} = () => gone() + kept();\n`;
    }
    const root = project({
      'src/lib/gone.ts': 'export function gone() { return 1; }\n',
      'src/lib/kept.ts': 'export function kept() { return 2; }\n',
      'src/lib/index.ts': "export * from './gone';\nexport * from './kept';\n",
      ...consumers,
    });
    try {
      buildFullIndex({ projectRoot: root });
      unlinkSync(join(root, 'src/lib/gone.ts'));
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Refreshed);
      // The barrel re-resolves its import of './gone'; no consumer is re-read.
      expect(r.restitched).toEqual(['src/lib/index.ts']);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('re-target: star re-export precedence by specifier, and a named re-export over a star one', () => {
    const root = project({
      'src/lib/a.ts': 'export function other() { return 0; }\n',
      'src/lib/b.ts': 'export function x() { return 1; }\n',
      'src/lib/c.ts': 'export function y() { return 3; }\n',
      'src/lib/index.ts': "export * from './a';\nexport * from './b';\nexport { y } from './c';\n",
      'src/app/use.ts': "import { x, y } from '../lib';\nexport const u = x() + y();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      // './a' sorts before './b': once a declares x, the chain ends there.
      write(root, { 'src/lib/a.ts': 'export function other() { return 0; }\nexport function x() { return 2; }\nexport function y() { return 9; }\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      const snap = new GraphStore(root).loadSnapshot();
      const targets = [...snap.edges.values()]
        .filter((e) => e.kind === EdgeKind.CallsSymbol && e.from === 'file:src/app/use.ts')
        .map((e) => e.to)
        .sort();
      // x now resolves to a (star precedence); y stays on c (a named re-export wins over a star one).
      expect(targets).toEqual(['symbol:src/lib/a.ts#x', 'symbol:src/lib/c.ts#y']);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('re-target: a renamed re-export chain whose target gains the original name', () => {
    const root = project({
      'src/lib/z.ts': 'export function other() { return 0; }\n',
      'src/lib/index.ts': "export { zz as n } from './z';\n",
      'src/app/use.ts': "import { n } from '../lib';\nexport const u = n();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/lib/z.ts': 'export function other() { return 0; }\nexport function zz() { return 1; }\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      const snap = new GraphStore(root).loadSnapshot();
      expect([...snap.edges.values()].some((e) => e.from === 'file:src/app/use.ts' && e.to === 'symbol:src/lib/z.ts#zz')).toBe(true);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('re-target: one edge stitched from two names that now resolve apart is re-read, and equals a full build', () => {
    const root = project({
      'src/lib/r.ts': 'export function real() { return 1; }\nexport function other() { return 2; }\n',
      'src/lib/index.ts': "export { real as a, real as b } from './r';\n",
      'src/app/use.ts': "import { a, b } from '../lib';\nexport const u = a() + b();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const before = [...new GraphStore(root).loadSnapshot().edges.values()].find(
        (e) => e.kind === EdgeKind.CallsSymbol && e.from === 'file:src/app/use.ts',
      )!;
      expect(before.data?.['via']).toEqual(['symbol:src/lib/index.ts#a', 'symbol:src/lib/index.ts#b']);
      write(root, { 'src/lib/index.ts': "export { real as a, other as b } from './r';\n" });
      const r = refresh(root);
      expect(r.state).toBe(GraphIndexState.Refreshed);
      expect(r.restitched).toEqual(['src/app/use.ts']);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test('re-target: two edges of one file swapping targets (review D1) both survive', () => {
    const root = project({
      'src/m.ts': 'export const c = 1;\nexport const d = 2;\n',
      'src/B.ts': "export { c as a, d as b } from './m';\n",
      'src/I.ts': "import { a, b } from './B';\nexport const x = a + b;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/B.ts': "export { d as a, c as b } from './m';\n" });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('re-target: an edge shifting onto another edge of the same file that is leaving (review D1)', () => {
    const root = project({
      'src/m2.ts': 'export function p() { return 1; }\n',
      'src/b1.ts': "export * from './b2';\n",
      'src/b2.ts': "export { p } from './m2';\n",
      'src/c3.ts': "import { p } from './b1';\nexport const u0 = p();\nimport { q } from './b1';\nexport const u1 = q();\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      write(root, { 'src/b1.ts': "export { p as q } from './m2';\n", 'src/b2.ts': '\n' });
      expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
      expect(diffAgainstFull(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  describe('WP1b deletions', () => {
    test('a file behind both a named and a star re-export deleted; consumers of both', () => {
      const root = project({
        'src/lib/a.ts': 'export function fa() { return 1; }\nexport function shared() { return 1; }\n',
        'src/lib/b.ts': 'export function shared() { return 2; }\n',
        'src/lib/index.ts': "export { fa } from './a';\nexport * from './a';\nexport * from './b';\n",
        'src/app/one.ts': "import { fa, shared } from '../lib';\nexport const o = fa() + shared();\n",
        'src/app/two.ts': "import { shared } from '../lib';\nexport const t = shared();\n",
      });
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/lib/a.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('several specifiers resolving to one deleted file', () => {
      const root = project({
        'src/d.ts': 'export const d = 1;\nexport const e = 2;\n',
        'src/use.ts': "import { d } from './d';\nimport { e } from './d.js';\nexport const u = d + e;\n",
      });
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/d.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('a target removed and replaced in the same refresh (foo.ts deleted, foo/index.ts added)', () => {
      const root = project({
        'src/foo.ts': 'export function foo() { return 1; }\n',
        'src/use.ts': "import { foo } from './foo';\nexport const u = foo();\n",
      });
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/foo.ts'));
        write(root, { 'src/foo/index.ts': 'export function foo() { return 2; }\n' });
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        const snap = new GraphStore(root).loadSnapshot();
        expect(importEdge(snap, 'src/use.ts', 'file:src/foo/index.ts')).toBeDefined();
        expect(diffAgainstFull(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('several deleted files sharing importers, and a high fan-in deletion', () => {
      const files: Record<string, string> = {
        'src/x.ts': 'export const x = 1;\n',
        'src/y.ts': 'export const y = 2;\n',
        'src/hub.ts': 'export function hub() { return 0; }\n',
      };
      for (let i = 0; i < 40; i += 1) {
        files[`src/c${i}.ts`] = `import { x } from './x';\nimport { y } from './y';\nimport { hub } from './hub';\nexport const v${i} = x + y + hub();\n`;
      }
      const root = project(files);
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/x.ts'));
        unlinkSync(join(root, 'src/y.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
        unlinkSync(join(root, 'src/hub.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('history: the generation before a deletion still holds the deleted file and its importers', () => {
      const root = project({
        'src/gone.ts': 'export const g = 1;\n',
        'src/user.ts': "import { g } from './gone';\nexport const u = g;\n",
      });
      try {
        buildFullIndex({ projectRoot: root });
        unlinkSync(join(root, 'src/gone.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        const store = new GraphStore(root);
        const prev = store.generations.previous(store.current()!)!;
        const old = store.loadGeneration(prev);
        expect(old.files.has('src/gone.ts')).toBe(true);
        expect(importEdge(old, 'src/user.ts', 'file:src/gone.ts')).toBeDefined();
        expect(importEdge(store.loadSnapshot(), 'src/user.ts', 'unresolved:./gone')).toBeDefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('a default export deleted behind `export { default as X }`, and a renamed default', () => {
      const root = project({
        'src/lib/d.ts': 'export default function first() { return 1; }\n',
        'src/lib/index.ts': "export { default as Thing } from './d';\n",
        'src/app/use.ts': "import { Thing } from '../lib';\nexport const u = Thing();\n",
      });
      try {
        buildFullIndex({ projectRoot: root });
        write(root, { 'src/lib/d.ts': 'export default function second() { return 2; }\n' });
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
        unlinkSync(join(root, 'src/lib/d.ts'));
        expect(refresh(root).state).toBe(GraphIndexState.Refreshed);
        expect(diffAgainstFull(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
