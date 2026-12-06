import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';
import { GraphStoreUnsafeLayout } from '../store/generation-store.ts';
import { GraphStore } from '../store/graph-store.ts';
import { ProcessLiveness, processLiveness } from '../store/process-identity.ts';

/**
 * alpha.33 WP1 — store safety (security review B1–B4, N1, N3): no write or
 * removal through a symbolic link, a publication is never undone, process
 * identity does not depend on the environment, a malformed pointer does not
 * block the rebuild, an unwritable store gives NOT VERIFIED.
 */

const CHILD = join(import.meta.dir, 'fixtures', 'a33-store-child.ts');

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-safe-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  return root;
}

describe('alpha.33 store safety', () => {
  test('B1: a symlinked store directory is never written through or pruned', () => {
    const root = project();
    const victim = mkdtempSync(join(tmpdir(), 'shrk-a33-victim-'));
    try {
      mkdirSync(join(victim, 'Documents'));
      writeFileSync(join(victim, 'Documents', 'keep.txt'), 'keep');
      mkdirSync(join(root, '.sharkcraft', 'graph'), { recursive: true });
      symlinkSync(victim, join(root, '.sharkcraft', 'graph', 'generations'));
      const store = new GraphStore(root);
      store.generations.prune();
      expect(readFileSync(join(victim, 'Documents', 'keep.txt'), 'utf8')).toBe('keep');
      expect(() => buildFullIndex({ projectRoot: root })).toThrow(GraphStoreUnsafeLayout);
      expect(readdirSync(victim)).toEqual(['Documents']);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(victim, { recursive: true, force: true });
    }
  });

  test('B1: a read over a symlinked store answers NOT VERIFIED instead of writing', () => {
    const root = project();
    const elsewhere = mkdtempSync(join(tmpdir(), 'shrk-a33-elsewhere-'));
    try {
      buildFullIndex({ projectRoot: root });
      const building = join(root, '.sharkcraft', 'graph', 'building');
      rmSync(building, { recursive: true, force: true });
      symlinkSync(elsewhere, building);
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test' });
      expect(r.state).toBe(GraphIndexState.Stale);
      expect(r.reason).toContain('could not be refreshed');
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test('B2: a prune that cannot remove an old generation never undoes the publication', () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const first = store.current()!;
      // Make the first generation undeletable, then push it out of retention.
      mkdirSync(join(first.dir, 'locked'));
      writeFileSync(join(first.dir, 'locked', 'f'), 'x');
      chmodSync(join(first.dir, 'locked'), 0o555);
      try {
        for (let i = 0; i < 4; i += 1) buildFullIndex({ projectRoot: root });
        const cur = store.current()!;
        expect(cur.seq).toBe(first.seq + 4);
        expect(existsSync(cur.dir)).toBe(true);
        expect(store.loadSnapshot().files.size).toBe(1);
      } finally {
        chmodSync(join(first.dir, 'locked'), 0o755);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('B3: a writer registered under another time zone and locale is alive', () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-a33-tz-'));
    const out = join(root, 'delayed.json');
    try {
      const p = Bun.spawn([process.execPath, CHILD, 'register-and-wait', root, out, '3000'], {
        env: { ...process.env, TZ: 'Asia/Tokyo', LC_ALL: 'hu_HU.UTF-8', LANG: 'hu_HU.UTF-8' },
        stdout: 'inherit',
        stderr: 'inherit',
      });
      for (let i = 0; i < 150 && !existsSync(`${out}.ready`); i += 1) Bun.sleepSync(20);
      const building = join(root, '.sharkcraft', 'graph', 'building');
      const [id] = readdirSync(building);
      const owner = JSON.parse(readFileSync(join(building, id!, 'owner.json'), 'utf8'));
      expect(processLiveness(owner)).toBe(ProcessLiveness.Alive);
      p.kill();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('B4: a malformed newest pointer: reads say corrupt, graph index publishes above it and recovers', () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      writeFileSync(join(store.generations.pointersDir, '000000000002'), 'garbage');
      const read = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test' });
      expect(read.state).toBe(GraphIndexState.Corrupt);
      expect(read.reason).toContain('shrk graph index');
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' });
      expect(r.state).toBe(GraphIndexState.Rebuilt);
      expect(store.current()!.seq).toBe(3);
      expect(store.loadSnapshot().files.size).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N3: a pointer naming "." or ".." is malformed', () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      writeFileSync(join(store.generations.pointersDir, '000000000002'), JSON.stringify({ seq: 2, generation: '..' }));
      expect(() => store.current()).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N1: a read over a store it cannot write answers NOT VERIFIED, without an exception', () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 3;\n');
      const dir = join(root, '.sharkcraft', 'graph');
      chmodSync(dir, 0o555);
      try {
        const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test' });
        expect(r.state).toBe(GraphIndexState.Stale);
        expect(r.reason).toContain('could not be refreshed');
      } finally {
        chmodSync(dir, 0o755);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the start time is readable under the fixed locale and time zone', () => {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { env: { PATH: process.env['PATH'] ?? '', LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' });
    expect(r.stdout.trim().length).toBeGreaterThan(0);
  });
});
