import { describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { detectGraphFreshness, graphFreshnessBehind, graphFreshnessRemedy } from '../indexer/incremental-updater.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';
import { GraphStore } from '../store/graph-store.ts';
import { isFingerprintStatTrusted } from '../store/file-fingerprint.ts';

/**
 * alpha.33 WP1 — freshness (G1 §4; §21.2, V1.11, V12.13, W3) and the
 * deadline (V1.7, V16.1).
 */

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-fresh-'));
  const all = {
    'package.json': JSON.stringify({ name: 'demo', private: true }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['libs/*/src/index.ts'] } } }),
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

describe('alpha.33 freshness', () => {
  test('a same-size edit with the modification time set back is still detected (change time moved)', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const p = join(root, 'src/a.ts');
      const before = statSync(p);
      writeFileSync(p, 'export const a = 2;\n'); // same size
      utimesSync(p, before.atime, before.mtime); // restore the modification time
      expect(statSync(p).size).toBe(before.size);
      expect(statSync(p).mtimeMs).toBe(before.mtimeMs);
      const f = detectGraphFreshness(root);
      expect(f.modified).toEqual(['src/a.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a file replaced by another (new inode, same size and times) is detected', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const p = join(root, 'src/a.ts');
      const before = statSync(p);
      writeFileSync(join(root, 'src/a.tmp'), 'export const a = 3;\n');
      utimesSync(join(root, 'src/a.tmp'), before.atime, before.mtime);
      renameSync(join(root, 'src/a.tmp'), p);
      expect(detectGraphFreshness(root).modified).toEqual(['src/a.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a touched file (equal content) is not behind and publishes nothing', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const ref = store.current()!;
      const p = join(root, 'src/a.ts');
      utimesSync(p, new Date(), new Date(Date.now() + 5000));
      const f = detectGraphFreshness(root);
      expect(graphFreshnessBehind(f)).toBe(0);
      expect(f.touched).toEqual(['src/a.ts']);
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' });
      expect(r.state).toBe(GraphIndexState.Current);
      expect(store.current()).toEqual(ref);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a tsconfig alias change is a configuration change: a read does not refresh, --changed rebuilds', () => {
    const root = project({ 'libs/x/src/index.ts': 'export const x = 1;\n', 'src/u.ts': "import { x } from '@lib/x';\nexport const u = x;\n" });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['libs/*/index.ts'] } } }));
      const f = detectGraphFreshness(root);
      expect(f.configChanged).toEqual(['tsconfig path aliases']);
      expect(graphFreshnessRemedy(f)).toBe('shrk graph index');
      const read = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test' });
      expect(read.state).toBe(GraphIndexState.Stale);
      const changed = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' });
      expect(changed.state).toBe(GraphIndexState.Rebuilt);
      expect(graphFreshnessBehind(detectGraphFreshness(root))).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a tsconfig edit that leaves the aliases equal is not a configuration change', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, baseUrl: '.', paths: { '@lib/*': ['libs/*/src/index.ts'] } } }),
      );
      expect(detectGraphFreshness(root).configChanged).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('W3: freshness reads only the manifest, file fingerprints and package nodes of the pinned generation', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const ref = new GraphStore(root).current()!;
      // Damage the edge files: freshness must not read them.
      for (const f of readdirSync(join(ref.dir, 'edges'))) writeFileSync(join(ref.dir, 'edges', f), '{garbage\n');
      const f = detectGraphFreshness(root);
      expect(f.hasIndex).toBe(true);
      expect(f.generation).toEqual(ref);
      expect(graphFreshnessBehind(f)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('freshness is measured against the generation it is given', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const first = store.current()!;
      writeFileSync(join(root, 'src/a.ts'), 'export const a = 22;\n');
      refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' });
      expect(store.current()!.seq).toBe(first.seq + 1);
      expect(detectGraphFreshness(root, { generation: first }).modified).toEqual(['src/a.ts']);
      expect(graphFreshnessBehind(detectGraphFreshness(root))).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V1.11: a file changed after it was read during a refresh is reported modified next time', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'src/a.ts'), 'export const a = 2;\n');
      expect(refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'test' }).state).toBe(
        GraphIndexState.Refreshed,
      );
      appendFileSync(join(root, 'src/a.ts'), '// later\n');
      expect(detectGraphFreshness(root).modified).toEqual(['src/a.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 deadline (V1.7, V16.1)', () => {
  test('a refresh past its deadline publishes nothing and leaves no build behind', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i += 1) files[`src/f${i}.ts`] = `export const v${i} = ${i};\n`;
    const root = project(files);
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const ref = store.current()!;
      const digest = store.manifestDigest();
      for (let i = 0; i < 200; i += 1) writeFileSync(join(root, `src/f${i}.ts`), `export const v${i} = ${i + 1};\n`);
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', deadline: Date.now() - 1 });
      expect(r.state).toBe(GraphIndexState.RefreshTimedOut);
      expect(store.current()).toEqual(ref);
      expect(store.manifestDigest()).toBe(digest);
      const building = readdirSync(store.storeDir).includes('building') ? readdirSync(join(store.storeDir, 'building')) : [];
      expect(building).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a read whose drift exceeds the read limit is not attempted (stale, with the remedy)', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'src/a.ts'), 'export const a = 2;\n');
      writeFileSync(join(root, 'src/b.ts'), 'export const b = 2;\n');
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', readDriftLimit: 1 });
      expect(r.state).toBe(GraphIndexState.Stale);
      expect(r.reason).toContain('shrk graph index --changed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 correctness review fixes', () => {
  test('B3: an asset appearing with no source change is behind, and the refresh equals a full build', () => {
    const root = project({ 'src/use.ts': "import cfg from './cfg.json';\nexport const c = cfg;\n" });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'src/cfg.json'), '{}\n');
      const f = detectGraphFreshness(root);
      expect(f.assetsChanged).toEqual(['src/cfg.json']);
      expect(graphFreshnessBehind(f)).toBe(1);
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test' });
      expect(r.state).toBe(GraphIndexState.Refreshed);
      const snap = new GraphStore(root).loadSnapshot();
      expect([...snap.edges.values()].some((e) => e.to === 'asset:./cfg.json')).toBe(true);
      expect(graphFreshnessBehind(detectGraphFreshness(root))).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('B2: explicit paths after an alias change take the full build, never stamp the new configuration', () => {
    const root = project({
      'libs/one/src/index.ts': 'export const v = 1;\n',
      'libs/two/src/index.ts': 'export const v = 2;\n',
      'src/use.ts': "import { v } from '@lib/one';\nexport const u = v;\n",
      'src/other.ts': 'export const o = 1;\n',
    });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/one': ['libs/two/src/index.ts'] } } }));
      writeFileSync(join(root, 'src/other.ts'), 'export const o = 2;\n');
      const r = refreshGraphIndex({
        projectRoot: root,
        mode: GraphRefreshMode.Changed,
        command: 'test',
        explicit: { changed: ['src/other.ts'], deleted: [] },
      });
      expect(r.state).toBe(GraphIndexState.Rebuilt);
      const snap = new GraphStore(root).loadSnapshot();
      expect([...snap.edges.values()].some((e) => e.from === 'file:src/use.ts' && e.to === 'file:libs/two/src/index.ts')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N5: a package.json main change that resolves to the same file is still a package divergence', () => {
    const root = project({
      'package.json': JSON.stringify({ name: 'demo', private: true, workspaces: ['packages/*'] }),
      'packages/p/package.json': JSON.stringify({ name: '@demo/p', main: 'dist/index.js' }),
      'packages/p/src/index.ts': 'export const a = 1;\n',
    });
    try {
      buildFullIndex({ projectRoot: root });
      writeFileSync(join(root, 'packages/p/package.json'), JSON.stringify({ name: '@demo/p', main: 'build/index.js' }));
      expect(detectGraphFreshness(root).packagesChanged).toEqual(['@demo/p']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('B4: a generation missing a store file is never loaded as a smaller graph', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': "import { a } from './a';\nexport const b = a;\n" });
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const ref = store.current()!;
      rmSync(join(ref.dir, 'edges', 'imports-file.jsonl'));
      let err: unknown;
      try {
        store.loadGeneration(ref);
      } catch (e) {
        err = e;
      }
      expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
      expect(() => store.loadSnapshot()).toThrow(/removed while it was read/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('N7: a file fingerprinted within the racy window of the index time is never trusted by stat', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      buildFullIndex({ projectRoot: root });
      const store = new GraphStore(root);
      const ref = store.current()!;
      const fp = store.readFingerprints(ref).get('src/a.ts')!;
      const st = statSync(join(root, 'src/a.ts'), { bigint: true });
      expect(isFingerprintStatTrusted(st, fp)).toBe(true);
      expect(isFingerprintStatTrusted(st, fp, fp.mtime + 500)).toBe(false);
      expect(isFingerprintStatTrusted(st, fp, fp.mtime + 10_000)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
