import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../store/graph-store.ts';
import { PublishOutcome } from '../store/generation-store.ts';
import { _setStartTimeReaderForTests, currentProcessIdentity } from '../store/process-identity.ts';
import { acquireWriterLock, LockAcquireOutcome } from '../store/writer-lock.ts';
import { NodeKind } from '../schema/node-kind.ts';
import type { INode } from '../schema/node.ts';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { buildGraphInMemory } from '../indexer/graph-build.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';

/**
 * alpha.33 WP1 — publication, pruning, crashes and the writer lock (the
 * invariants of the G1 approval §3; V12.1–V12.11). Concurrency runs in real
 * child processes.
 */

const CHILD = join(import.meta.dir, 'fixtures', 'a33-store-child.ts');
const BUN = process.execPath;

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function snapshot(n: number): { nodes: INode[]; files: Parameters<GraphStore['writeSnapshot']>[2] } {
  const nodes: INode[] = [];
  const files = [];
  for (let i = 0; i < n; i += 1) {
    nodes.push({ id: `file:f${i}.ts`, kind: NodeKind.File, label: `f${i}.ts`, path: `f${i}.ts`, data: { n } });
    files.push({ path: `f${i}.ts`, mtime: 1, mtimeNs: '1', ctimeNs: '1', ino: String(i + 1), sha1: String(n), sizeBytes: n, language: 'typescript', nodeId: `file:f${i}.ts` });
  }
  return { nodes, files };
}

function publish(store: GraphStore, n: number): void {
  const s = snapshot(n);
  store.writeSnapshot(s.nodes, [], s.files, {
    projectRoot: 'x',
    lastIndexedAt: 'x',
    lastIndexDurationMs: 0,
    filesIndexed: n,
    nodesByKind: {},
    edgesByKind: {},
    workspacePackages: [],
  });
}

function runChildren(argvs: string[][]): Promise<number[]> {
  return Promise.all(
    argvs.map(
      (argv) =>
        new Promise<number>((resolve) => {
          const p = spawn(BUN, [CHILD, ...argv], { stdio: 'inherit' });
          p.on('exit', (code, signal) => resolve(signal ? 137 : (code ?? 1)));
        }),
    ),
  );
}

function lines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('alpha.33 publication protocol', () => {
  test('concurrent writers without the lock: one publication per sequence, no regression, no gap', async () => {
    const root = tmp('shrk-a33-pub-');
    const out = join(root, 'outcomes.jsonl');
    try {
      const codes = await runChildren([0, 1, 2, 3].map((k) => ['publish', root, '12', out, String(3 + k * 10)]));
      // Every writer finished cleanly: publishing or losing, never crashing.
      expect(codes).toEqual([0, 0, 0, 0]);
      expect(lines(out).length).toBe(48);
      const rows = lines(out);
      const published = rows.filter((r) => r['outcome'] === 'published').map((r) => r['seq'] as number);
      expect(published.length).toBeGreaterThan(0);
      expect(new Set(published).size).toBe(published.length);
      const sorted = [...published].sort((a, b) => a - b);
      expect(sorted).toEqual(Array.from({ length: sorted.length }, (_, i) => i + 1));
      const store = new GraphStore(root);
      expect(store.current()!.seq).toBe(sorted[sorted.length - 1]!);
      const snap = store.loadSnapshot();
      expect(snap.manifest.generation).toBe(store.current()!.id);
      expect(store.verifyDigest().ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test('a writer cannot replace an already published successor', () => {
    const root = tmp('shrk-a33-succ-');
    try {
      const store = new GraphStore(root);
      publish(store, 2);
      const base = store.current()!;
      const w1 = store.generations.beginGeneration('a');
      const w2 = store.generations.beginGeneration('b');
      const s = snapshot(3);
      store.writeGeneration(w1, s.nodes, [], s.files, { projectRoot: 'x', lastIndexedAt: 'x', lastIndexDurationMs: 0, filesIndexed: 3, nodesByKind: {}, edgesByKind: {}, workspacePackages: [] });
      store.writeGeneration(w2, s.nodes, [], s.files, { projectRoot: 'x', lastIndexedAt: 'x', lastIndexDurationMs: 0, filesIndexed: 3, nodesByKind: {}, edgesByKind: {}, workspacePackages: [] });
      expect(store.generations.publish(w1, base.seq).outcome).toBe(PublishOutcome.Published);
      const winner = store.current()!;
      expect(store.generations.publish(w2, base.seq).outcome).toBe(PublishOutcome.Superseded);
      store.generations.abandon(w2);
      expect(store.current()).toEqual(winner);
      expect(readFileSync(join(store.generations.pointersDir, String(winner.seq).padStart(12, '0')), 'utf8')).toContain(w1.id);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a delayed writer cannot reuse a sequence: pointers are not pruned while it is registered', async () => {
    const root = tmp('shrk-a33-delay-');
    const out = join(root, 'delayed.json');
    try {
      const store = new GraphStore(root);
      publish(store, 2);
      const child = runChildren([['register-and-wait', root, out, '2500']]);
      for (let i = 0; i < 100 && !existsSync(`${out}.ready`); i += 1) Bun.sleepSync(20);
      expect(readFileSync(`${out}.ready`, 'utf8')).toBe('1');
      for (let i = 0; i < 5; i += 1) publish(store, 4 + i); // each publish prunes
      // The delayed writer is registered: no pointer was pruned.
      expect(store.generations.listPointers()).toEqual([1, 2, 3, 4, 5, 6]);
      await child;
      const result = JSON.parse(readFileSync(out, 'utf8'));
      expect(result.outcome).toBe(PublishOutcome.Superseded);
      expect(store.current()!.seq).toBe(6);
      publish(store, 20);
      expect(store.generations.listPointers()).toEqual([5, 6, 7]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  test('pruning keeps the current, the previous and live writers; removes dead writers and unreferenced generations', () => {
    const root = tmp('shrk-a33-prune-');
    try {
      const store = new GraphStore(root);
      for (let i = 0; i < 6; i += 1) publish(store, 2 + i);
      const live = store.generations.beginGeneration('live');
      // A dead writer's build and a dead writer's unsealed generation.
      const deadOwner = { pid: 2147483646, startTime: 'never', command: 'dead', createdAt: 'x' };
      mkdirSync(join(store.generations.buildingDir, 'deadbuild-2147483646-x'), { recursive: true });
      writeFileSync(join(store.generations.buildingDir, 'deadbuild-2147483646-x', 'owner.json'), JSON.stringify(deadOwner));
      mkdirSync(join(store.generations.generationsDir, 'deadgen-2147483646-y'), { recursive: true });
      writeFileSync(join(store.generations.generationsDir, 'deadgen-2147483646-y', 'owner.json'), JSON.stringify(deadOwner));
      store.generations.prune();
      const gens = readdirSync(store.generations.generationsDir).sort();
      const retained = store.generations.listPointers().map((s) => store.generations.readPointer(s)!.id).sort();
      expect(gens).toEqual(retained);
      expect(existsSync(live.dir)).toBe(true);
      expect(existsSync(join(store.generations.buildingDir, 'deadbuild-2147483646-x'))).toBe(false);
      // The live writer blocked pointer pruning.
      store.generations.abandon(live);
      store.generations.prune();
      expect(store.generations.listPointers()).toEqual([4, 5, 6]);
      expect(store.current()!.seq).toBe(6);
      expect(store.loadSnapshot().nodes.size).toBe(7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('history comes from real publications only (pointer n-1), never an abandoned build', () => {
    const root = tmp('shrk-a33-hist-');
    try {
      const store = new GraphStore(root);
      publish(store, 2);
      const first = store.current()!;
      const abandoned = store.generations.beginGeneration('abandoned');
      const s = snapshot(9);
      store.writeGeneration(abandoned, s.nodes, [], s.files, { projectRoot: 'x', lastIndexedAt: 'x', lastIndexDurationMs: 0, filesIndexed: 9, nodesByKind: {}, edgesByKind: {}, workspacePackages: [] });
      store.generations.abandon(abandoned);
      publish(store, 3);
      const cur = store.current()!;
      expect(store.generations.previous(cur)).toEqual(first);
      expect(store.loadGeneration(store.generations.previous(cur)!).nodes.size).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('readers during 40 publications always load one whole generation', async () => {
    const root = tmp('shrk-a33-read-');
    try {
      publish(new GraphStore(root), 5);
      const outs = [0, 1, 2].map((i) => join(root, `reader-${i}.json`));
      const codes = await runChildren([
        ['publish', root, '40', join(root, 'pub.jsonl'), '4'],
        ...outs.map((o) => ['read', root, '4000', o]),
      ]);
      expect(codes).toEqual([0, 0, 0, 0]);
      for (const o of outs) {
        const r = JSON.parse(readFileSync(o, 'utf8'));
        expect(r.mixed).toBe(0);
        expect(r.ok).toBeGreaterThan(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  for (const [step, published] of [
    ['half-written', false],
    ['registered', false],
    ['renamed', false],
    ['pointer-written', false],
    ['linked', true],
    ['sealed', true],
  ] as const) {
    test(`a writer killed at "${step}": the current generation is ${published ? 'the new' : 'the old'} one; the next writer cleans up`, () => {
      const root = tmp('shrk-a33-crash-');
      try {
        const store = new GraphStore(root);
        publish(store, 4);
        const res = spawnSync(BUN, [CHILD, 'crash', root, step, '7'], { stdio: 'inherit' });
        expect(res.signal ?? res.status).not.toBe(0);
        const snap = store.loadSnapshot();
        expect(snap.nodes.size).toBe(published ? 7 : 4);
        expect(store.verifyDigest().ok).toBe(true);
        publish(store, 9);
        expect(store.loadSnapshot().nodes.size).toBe(9);
        const building = existsSync(store.generations.buildingDir) ? readdirSync(store.generations.buildingDir) : [];
        expect(building).toEqual([]);
        const retained = new Set(store.generations.listPointers().map((s) => store.generations.readPointer(s)!.id));
        expect(readdirSync(store.generations.generationsDir).every((g) => retained.has(g))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30000);
  }
});

describe('alpha.33 writer lock (efficiency only)', () => {
  test('8 processes: exactly one holder at any time', async () => {
    const root = tmp('shrk-a33-lock-');
    const out = join(root, 'intervals.jsonl');
    try {
      mkdirSync(join(root, '.sharkcraft', 'graph'), { recursive: true });
      // A dead owner's lock planted first: it must be taken over, once.
      writeFileSync(
        join(root, '.sharkcraft', 'graph', 'writer.lock'),
        JSON.stringify({ pid: 2147483646, startTime: 'never', nonce: 'dead', command: 'dead', createdAt: 'x' }),
      );
      const codes = await runChildren(Array.from({ length: 8 }, () => ['lock', root, '120', out, '30000']));
      expect(codes.every((c) => c === 0)).toBe(true);
      const held = lines(out).filter((r) => r['outcome'] === 'held') as Array<{ start: number; end: number }>;
      expect(held.length).toBe(8);
      held.sort((a, b) => a.start - b.start);
      for (let i = 1; i < held.length; i += 1) expect(held[i]!.start).toBeGreaterThanOrEqual(held[i - 1]!.end);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test('a live pid with another start time is a dead owner; a matching identity is alive', () => {
    const root = tmp('shrk-a33-lockid-');
    try {
      const dir = join(root, '.sharkcraft', 'graph');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'writer.lock'), JSON.stringify({ pid: process.pid, startTime: 'Thu Jan 1 00:00:00 1970', nonce: 'reused', command: 'x', createdAt: 'x' }));
      const taken = acquireWriterLock(dir, 'test', Date.now() + 2000);
      expect(taken.outcome).toBe(LockAcquireOutcome.Acquired);
      taken.lock!.release();
      const me = currentProcessIdentity();
      writeFileSync(join(dir, 'writer.lock'), JSON.stringify({ ...me, nonce: 'alive', command: 'x', createdAt: 'x' }));
      const waited = acquireWriterLock(dir, 'test', Date.now() + 300);
      expect(waited.outcome).toBe(LockAcquireOutcome.TimedOut);
      expect(existsSync(join(dir, 'writer.lock'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an unreadable start time counts as alive: the waiter times out and the lock stays', () => {
    const root = tmp('shrk-a33-lockunk-');
    try {
      const dir = join(root, '.sharkcraft', 'graph');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'writer.lock'), JSON.stringify({ pid: process.pid, startTime: 'x', nonce: 'n', command: 'x', createdAt: 'x' }));
      _setStartTimeReaderForTests(() => null);
      try {
        const r = acquireWriterLock(dir, 'test', Date.now() + 300);
        expect(r.outcome).toBe(LockAcquireOutcome.TimedOut);
        expect(JSON.parse(readFileSync(join(dir, 'writer.lock'), 'utf8')).nonce).toBe('n');
      } finally {
        _setStartTimeReaderForTests(undefined);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 writer entry points together (V12.11)', () => {
  test('a read refresh, graph index --changed and graph index started together: the store ends equal to a full build', async () => {
    const root = tmp('shrk-a33-entry-');
    const out = join(root, 'entry.jsonl');
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      mkdirSync(join(root, 'src'));
      for (let i = 0; i < 30; i += 1) writeFileSync(join(root, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'src', 'f1.ts'), 'export const v1 = 100;\n');
      const before = new GraphStore(root).current()!.seq;
      await runChildren([
        ['refresh', root, 'read', out],
        ['refresh', root, 'changed', out],
        ['refresh', root, 'full', out],
      ]);
      const rows = lines(out);
      expect(rows.length).toBe(3);
      const states = rows.map((r) => r['state']);
      expect(states).toContain(GraphIndexState.Rebuilt);
      for (const s of states) {
        expect([GraphIndexState.Refreshed, GraphIndexState.Rebuilt, GraphIndexState.Current]).toContain(s as GraphIndexState);
      }
      // At most one incremental publication besides the full build.
      expect(new GraphStore(root).current()!.seq - before).toBeLessThanOrEqual(2);
      const published = new GraphStore(root).loadSnapshot();
      const full = buildGraphInMemory(root);
      expect([...published.edges.keys()].sort()).toEqual([...full.edges.keys()].sort());
      expect(JSON.stringify([...published.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1)))).toBe(
        JSON.stringify([...full.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});

describe('alpha.33 no-drift refresh (W4, V1.3)', () => {
  test('nothing changed: no lock, no new pointer, no new generation, content unchanged', () => {
    const root = tmp('shrk-a33-nodrift-');
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const ref = store.current()!;
      const pointers = store.generations.listPointers();
      const metaMtime = statSync(join(ref.dir, 'meta.json')).mtimeMs;
      const digest = store.manifestDigest();
      for (const mode of [GraphRefreshMode.Read, GraphRefreshMode.Changed]) {
        const r = refreshGraphIndex({ projectRoot: root, mode, command: 'test' });
        expect(r.state).toBe(GraphIndexState.Current);
        expect(r.generation).toEqual(ref);
      }
      expect(store.generations.listPointers()).toEqual(pointers);
      expect(readdirSync(store.generations.generationsDir)).toEqual([ref.id]);
      expect(statSync(join(ref.dir, 'meta.json')).mtimeMs).toBe(metaMtime);
      expect(store.manifestDigest()).toBe(digest);
      expect(existsSync(join(store.storeDir, 'writer.lock'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
