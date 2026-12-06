import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { buildGraphImpactPayload } from '../query/graph-impact-payload.ts';
import { GraphQueryApi } from '../query/query-api.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IEdge } from '../schema/edge.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';
import { NodeKind } from '../schema/node-kind.ts';
import type { INode } from '../schema/node.ts';

/** alpha.33 WP2 — the one reverse closure (plan §14.1; V2.3, V2.4, V12.17, V12.18). */

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-closure-'));
  for (const [rel, body] of Object.entries({ 'package.json': JSON.stringify({ name: 'demo', private: true }), ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function node(api: GraphQueryApi, id: string): INode {
  return api.neighbours(id)!.node;
}

describe('alpha.33 one reverse closure', () => {
  test('V2.3: maxDepth 1, 2 and none on a chain of 5', () => {
    const files: Record<string, string> = { 'src/f0.ts': 'export const v0 = 0;\n' };
    for (let i = 1; i <= 5; i += 1) files[`src/f${i}.ts`] = `import { v${i - 1} } from './f${i - 1}';\nexport const v${i} = v${i - 1};\n`;
    const root = project(files);
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const f0 = node(api, 'file:src/f0.ts');
      const d1 = api.reverseClosure([f0], { maxDepth: 1 });
      expect([...d1.reached.keys()]).toEqual(['file:src/f1.ts']);
      expect(d1.depthLimited).toBe(true);
      expect(api.reverseClosure([f0], { maxDepth: 2 }).reached.size).toBe(2);
      const all = api.reverseClosure([f0]);
      expect([...all.reached.values()].map((e) => [e.id, e.distance])).toEqual(
        [1, 2, 3, 4, 5].map((i) => [`file:src/f${i}.ts`, i]),
      );
      expect(all.depthLimited).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V2.4: a display limit of 2 on 10 dependents — the walk reaches 10, the display shows 2 and says 10', () => {
    const files: Record<string, string> = { 'src/core.ts': 'export const c = 1;\n' };
    for (let i = 0; i < 10; i += 1) files[`src/u${i}.ts`] = `import { c } from './core';\nexport const u${i} = c;\n`;
    const root = project(files);
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const { payload, closure } = buildGraphImpactPayload(api, node(api, 'file:src/core.ts'), { maxDepth: 5, limit: 2 });
      expect(closure.reached.size).toBe(10);
      expect(payload.directDependents.length).toBe(2);
      expect(payload.totalDirect).toBe(10);
      expect(payload.totalReached).toBe(10);
      expect(payload.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.17: a package anchor to depth 3 through a package cycle — each dependent once', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'demo', private: true, workspaces: ['packages/*'] }),
    };
    // a ← b ← c ← d, and a cycle c ↔ e.
    const deps: Record<string, string[]> = { a: [], b: ['a'], c: ['b', 'e'], d: ['c'], e: ['c'] };
    for (const [p, ds] of Object.entries(deps)) {
      files[`packages/${p}/package.json`] = JSON.stringify({ name: `@demo/${p}`, main: 'src/index.ts' });
      files[`packages/${p}/src/index.ts`] =
        ds.map((d) => `import { ${d} } from '@demo/${d}';`).join('\n') + `\nexport const ${p} = 1;\n`;
    }
    const root = project(files);
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const c3 = api.reverseClosure([node(api, 'package:@demo/a')], { maxDepth: 3 });
      expect([...c3.reached.values()].map((e) => [e.id, e.distance]).sort()).toEqual([
        ['package:@demo/b', 1],
        ['package:@demo/c', 2],
        ['package:@demo/d', 3],
        ['package:@demo/e', 3],
      ]);
      // Packages never cross into files.
      expect([...c3.reached.keys()].every((id) => id.startsWith('package:'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.18: two roots at equal distance from one file — via is the smaller root id, viaCount 2', () => {
    const root = project({
      'src/b.ts': 'export const b = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/spec.spec.ts': "import { a } from './a';\nimport { b } from './b';\nexport const s = a + b;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const c = api.reverseClosure([node(api, 'file:src/b.ts'), node(api, 'file:src/a.ts')], { attribution: true });
      expect(c.reached.get('file:src/spec.spec.ts')).toEqual({ id: 'file:src/spec.spec.ts', distance: 1, via: 'file:src/a.ts', viaCount: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a symbol root: referencing files first (not its declaring file), then their importers; a cycle ends', () => {
    const root = project({
      'src/decl.ts': "import { loop } from './loop';\nexport function target() { return loop; }\n",
      'src/user.ts': "import { target } from './decl';\nexport const u = target();\n",
      'src/loop.ts': "import { u } from './user';\nexport const loop = u;\n",
    });
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const c = api.reverseClosure([node(api, 'symbol:src/decl.ts#target')]);
      expect(c.reached.get('file:src/user.ts')?.distance).toBe(1);
      expect(c.reached.get('file:src/loop.ts')?.distance).toBe(2);
      expect(c.reached.get('file:src/decl.ts')?.distance).toBe(3);
      expect(c.reached.size).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 WP2 review: the closure stays linear in what it reaches', () => {
  /** 3,000 roots, one hub importing them all, 20,000 files importing the hub. */
  function hubGraph(roots: number, fanIn: number): { api: GraphQueryApi; roots: INode[] } {
    const nodes = new Map<string, INode>();
    const edges = new Map<string, IEdge>();
    const file = (path: string): INode => {
      const n: INode = { id: `file:${path}`, kind: NodeKind.File, label: path, path };
      nodes.set(n.id, n);
      return n;
    };
    const imports = (from: INode, to: INode): void => {
      const id = `${from.id}->${to.id}`;
      edges.set(id, { id, from: from.id, to: to.id, kind: EdgeKind.ImportsFile, source: 'test' });
    };
    const hub = file('src/hub.ts');
    const rootNodes: INode[] = [];
    for (let i = 0; i < roots; i += 1) {
      const r = file(`src/root${i}.ts`);
      rootNodes.push(r);
      imports(hub, r);
    }
    for (let i = 0; i < fanIn; i += 1) imports(file(`src/user${i}.ts`), hub);
    const snap = { manifest: {} as never, nodes, edges, files: new Map() } as IGraphSnapshot;
    return { api: new GraphQueryApi(snap), roots: rootNodes };
  }

  test('3,000 roots over a 20,000-file hub: the default walk and the attributed walk stay small and fast', () => {
    const { api, roots } = hubGraph(3000, 20000);
    // Before the fix every reached file carried its own copy of the 3,000-root
    // set (13 s here); a copy per reached file under attribution costs about
    // 4 GB. Measured now: ~20 ms and ~30 MB. The heap bound pins the sharing;
    // the time bound is loose enough that load cannot flake it.
    const gc = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc;
    let t = performance.now();
    const plain = api.reverseClosure(roots);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(plain.reached.size).toBe(20001);
    expect(plain.reached.get('file:src/user0.ts')?.via).toBeUndefined();
    gc?.(true);
    const heapBefore = process.memoryUsage().heapUsed;
    t = performance.now();
    const attributed = api.reverseClosure(roots, { attribution: true });
    expect(performance.now() - t).toBeLessThan(1000);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(400 * 1024 * 1024);
    expect(attributed.reached.get('file:src/user0.ts')?.viaCount).toBe(3000);
  });
});
