import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../store/graph-store.ts';
import { _setGenerationFaultHookForTests, type IGenerationRef } from '../store/generation-store.ts';
import { currentProcessIdentity } from '../store/process-identity.ts';
import { acquireWriterLock, LockAcquireOutcome, removeLockLeftovers } from '../store/writer-lock.ts';
import { NodeKind } from '../schema/node-kind.ts';
import type { INode } from '../schema/node.ts';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';

/**
 * alpha.33 acceptance cases of the store publication that the other a33 suites
 * do not pin by shape: V12.1, V12.4, V12.9, V12.10 and V1.5. V12.6 (written for
 * per-entry lock files) is superseded under the single writer.lock design by
 * "8 processes: exactly one holder at any time" in a33-publication.test.ts; it is
 * not pinned here.
 */

const DEAD_PID = 2147483646;

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function publish(store: GraphStore, n: number): void {
  const nodes: INode[] = [];
  const files = [];
  for (let i = 0; i < n; i += 1) {
    nodes.push({ id: `file:f${i}.ts`, kind: NodeKind.File, label: `f${i}.ts`, path: `f${i}.ts`, data: { n } });
    files.push({ path: `f${i}.ts`, mtime: 1, mtimeNs: '1', ctimeNs: '1', ino: String(i + 1), sha1: String(n), sizeBytes: n, language: 'typescript', nodeId: `file:f${i}.ts` });
  }
  store.writeSnapshot(nodes, [], files, {
    projectRoot: 'x',
    lastIndexedAt: 'x',
    lastIndexDurationMs: 0,
    filesIndexed: n,
    nodesByKind: {},
    edgesByKind: {},
    workspacePackages: [],
  });
}

/** True when the snapshot is exactly one generation (every part encodes the same n). */
function isWhole(snap: ReturnType<GraphStore['loadGeneration']>): boolean {
  const n = snap.nodes.size;
  return (
    snap.manifest.generation === snap.generation?.id &&
    snap.manifest.filesIndexed === n &&
    snap.files.size === n &&
    [...snap.nodes.values()].every((node) => node.data?.['n'] === n) &&
    [...snap.files.values()].every((f) => f.sha1 === String(n))
  );
}

describe('V12.1 a reader paused across publications', () => {
  test('V12.1 a pointer read, then five publications and pruning: the old reference fails closed, a fresh load is one whole generation', () => {
    const root = tmp('shrk-a33-v121-');
    try {
      const store = new GraphStore(root);
      publish(store, 3);
      const stale: IGenerationRef = store.current()!;
      for (let i = 0; i < 5; i += 1) publish(store, 10 + i);
      expect(existsSync(stale.dir)).toBe(false);
      let thrown: NodeJS.ErrnoException | undefined;
      try {
        store.loadGeneration(stale);
      } catch (err) {
        thrown = err as NodeJS.ErrnoException;
      }
      // Never a smaller graph: the vanished generation is an error.
      expect(thrown?.code).toBe('ENOENT');
      const snap = store.loadSnapshot();
      expect(snap.nodes.size).toBe(14);
      expect(isWhole(snap)).toBe(true);
      expect(snap.generation!.seq).toBe(store.current()!.seq);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.1 publications and pruning after the manifest and before the node files of one load: the load is one whole generation or fails closed', () => {
    const root = tmp('shrk-a33-v121b-');
    try {
      const store = new GraphStore(root);
      publish(store, 3);
      const ref = store.current()!;
      let calls = 0;
      let outcome: 'whole' | 'closed' | undefined;
      try {
        const snap = store.loadGeneration(ref, () => {
          calls += 1;
          if (calls === 2) for (let i = 0; i < 5; i += 1) publish(store, 10 + i);
        });
        outcome = isWhole(snap) ? 'whole' : undefined;
      } catch (err) {
        outcome = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'closed' : undefined;
      }
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(existsSync(ref.dir)).toBe(false);
      expect(outcome).toBeDefined();
      expect(isWhole(store.loadSnapshot())).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('V12.4 leftovers of killed writers', () => {
  test('V12.4 planted temporary files and orphan generations are removed by the next pruning; the current and the previous publication stay', () => {
    const root = tmp('shrk-a33-v124-');
    try {
      const store = new GraphStore(root);
      for (let i = 0; i < 5; i += 1) publish(store, 2 + i);
      const cur = store.current()!;
      const prev = store.generations.previous(cur)!;
      const g = store.generations;
      // A generation whose writer died after writing the pointer's temporary file.
      mkdirSync(join(g.generationsDir, 'orphanA-2147483646-a'), { recursive: true });
      writeFileSync(join(g.generationsDir, 'orphanA-2147483646-a', 'pointer.tmp'), '{"seq":99');
      writeFileSync(
        join(g.generationsDir, 'orphanA-2147483646-a', 'owner.json'),
        JSON.stringify({ pid: DEAD_PID, startTime: 'never', command: 'dead', createdAt: 'x' }),
      );
      // A sealed generation no retained pointer names.
      mkdirSync(join(g.generationsDir, 'orphanB-1-b'), { recursive: true });
      // A build killed before its owner record was renamed into place.
      mkdirSync(join(g.buildingDir, 'orphanC-2147483646-c'), { recursive: true });
      writeFileSync(join(g.buildingDir, 'orphanC-2147483646-c', 'owner.json.tmp'), '{"pid"');
      g.prune();
      expect(existsSync(join(g.generationsDir, 'orphanA-2147483646-a'))).toBe(false);
      expect(existsSync(join(g.generationsDir, 'orphanB-1-b'))).toBe(false);
      expect(existsSync(join(g.buildingDir, 'orphanC-2147483646-c'))).toBe(false);
      expect(existsSync(cur.dir)).toBe(true);
      expect(existsSync(prev.dir)).toBe(true);
      expect(g.listPointers()).toEqual([3, 4, 5]);
      expect(store.loadSnapshot().nodes.size).toBe(6);
      expect(store.loadGeneration(prev).nodes.size).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.4 lock temporary and moved-aside files of dead processes are removed; those of a running process stay', () => {
    const root = tmp('shrk-a33-v124l-');
    try {
      const dir = join(root, '.sharkcraft', 'graph');
      mkdirSync(dir, { recursive: true });
      const dead = [`writer.lock.tmp-${DEAD_PID}-aa`, `writer.lock.dead-${DEAD_PID}-bb`];
      const alive = [`writer.lock.tmp-${process.pid}-cc`, `writer.lock.dead-${process.pid}-dd`];
      for (const n of [...dead, ...alive]) writeFileSync(join(dir, n), '{"pid"');
      removeLockLeftovers(dir);
      for (const n of dead) expect(existsSync(join(dir, n))).toBe(false);
      for (const n of alive) expect(existsSync(join(dir, n))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('V12.9 / V12.10 under the single writer.lock design', () => {
  test('V12.9 a writer killed while writing its lock leaves only a temporary file: later writers take the lock and the leftover is removed', () => {
    const root = tmp('shrk-a33-v129-');
    try {
      const dir = join(root, '.sharkcraft', 'graph');
      mkdirSync(dir, { recursive: true });
      const leftover = join(dir, `writer.lock.tmp-${DEAD_PID}-ab12`);
      writeFileSync(leftover, '{"pid":2147'); // half a record, never linked
      const r = acquireWriterLock(dir, 'test', Date.now() + 1000);
      expect(r.outcome).toBe(LockAcquireOutcome.Acquired);
      r.lock!.release();
      removeLockLeftovers(dir);
      expect(existsSync(leftover)).toBe(false);
      expect(existsSync(join(dir, 'writer.lock'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.9 an unreadable writer.lock (damage) blocks only for the grace period, then is reclaimed', () => {
    const root = tmp('shrk-a33-v129b-');
    try {
      const dir = join(root, '.sharkcraft', 'graph');
      mkdirSync(dir, { recursive: true });
      const lock = join(dir, 'writer.lock');
      writeFileSync(lock, '');
      // Fresh: it may be mid-creation by something else, so the waiter times out and breaks nothing.
      expect(acquireWriterLock(dir, 'test', Date.now() + 200).outcome).toBe(LockAcquireOutcome.TimedOut);
      expect(existsSync(lock)).toBe(true);
      // Past the grace period it is not a writer any more: reclaimed.
      const old = new Date(Date.now() - 5 * 60_000);
      utimesSync(lock, old, old);
      const r = acquireWriterLock(dir, 'test', Date.now() + 2000);
      expect(r.outcome).toBe(LockAcquireOutcome.Acquired);
      r.lock!.release();
      expect(readdirSync(dir).filter((n) => n.startsWith('writer.lock'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V12.10 a writer whose lock was taken over by another publishes nothing: the other result stays current and the other lock is not released', () => {
    const root = tmp('shrk-a33-v1210-');
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      mkdirSync(join(root, 'src'));
      for (let i = 0; i < 10; i += 1) writeFileSync(join(root, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const base = store.current()!;
      writeFileSync(join(root, 'src', 'f1.ts'), 'export const v1 = 100;\n');

      const lockPath = join(store.storeDir, 'writer.lock');
      const foreign = { ...currentProcessIdentity(), nonce: 'takeover', command: 'other', createdAt: 'x' };
      let tookOver = false;
      let inNested = false;
      let otherGeneration: string | undefined;
      _setGenerationFaultHookForTests((stepName) => {
        if (inNested) return;
        if (stepName === 'registered' && !tookOver) {
          // The lock is reclaimed by another writer while this one builds.
          tookOver = true;
          rmSync(lockPath, { force: true });
          writeFileSync(lockPath, JSON.stringify(foreign));
        } else if (stepName === 'renamed' && otherGeneration === undefined) {
          // The other writer publishes the successor first (publish is under way: its generation moved).
          inNested = true;
          try {
            publish(store, 4);
          } finally {
            inNested = false;
          }
          otherGeneration = store.current()!.id;
        }
      });
      let result;
      try {
        result = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'first' });
      } finally {
        _setGenerationFaultHookForTests(undefined);
      }
      expect(tookOver).toBe(true);
      expect(result.state).toBe(GraphIndexState.Stale);
      expect(result.reason).toContain('superseded');
      const cur = store.current()!;
      expect(cur.seq).toBe(base.seq + 1);
      expect(cur.id).toBe(otherGeneration!);
      expect(store.loadSnapshot().nodes.size).toBe(4);
      expect(store.generations.listPointers().length).toBe(2);
      // The first writer's generation is gone and its release left the other owner's lock alone.
      expect(readdirSync(store.generations.generationsDir).every((id) => id === cur.id || id === base.id)).toBe(true);
      expect(JSON.parse(readFileSync(lockPath, 'utf8')).nonce).toBe('takeover');
    } finally {
      _setGenerationFaultHookForTests(undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('V1.5 incremental refresh work scales with the change', () => {
  const TOTAL = 2000;
  for (const changed of [10, 100, 1000]) {
    test(`V1.5 ${changed} of ${TOTAL} modified files: the refresh reports exactly those files, never the whole fixture`, () => {
      const root = tmp('shrk-a33-v15-');
      try {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
        mkdirSync(join(root, 'src'));
        for (let i = 0; i < TOTAL; i += 1) writeFileSync(join(root, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
        buildFullIndex({ projectRoot: root });
        const expected: string[] = [];
        for (let i = 0; i < changed; i += 1) {
          // The export surface stays the same, so nothing outside the changed set is re-stitched.
          writeFileSync(join(root, 'src', `f${i}.ts`), `export const v${i} = ${i + 100000};\n`);
          expected.push(`src/f${i}.ts`);
        }
        const r = refreshGraphIndex({
          projectRoot: root,
          mode: GraphRefreshMode.Changed,
          command: 'test',
          crossoverFiles: TOTAL, // the incremental path at every size
        });
        expect(r.state).toBe(GraphIndexState.Refreshed);
        expect([...r.updated].sort()).toEqual([...expected].sort());
        expect(r.deleted).toEqual([]);
        expect(r.updated.length + r.restitched.length).toBeLessThan(TOTAL);
        expect(r.restitched.every((p) => expected.includes(p))).toBe(true);
        expect(r.updateStats?.changed).toBe(changed);
        expect(r.updateStats?.reresolved).toBe(0);
        expect(r.updateStats?.defaultImporters).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60000);
  }
});
