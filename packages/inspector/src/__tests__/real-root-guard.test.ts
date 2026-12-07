import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { createRealRootGuard } from '../real-root-guard.ts';

/** The shipped rule before the guard: `realpathSync` of the path, strictly inside the real root; unresolvable is outside. */
function oracle(root: string, rel: string): boolean {
  try {
    const r = relative(root, realpathSync(join(root, rel)));
    return r !== '' && r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r);
  } catch {
    return false;
  }
}

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const scratch = (p: string): string => {
  const d = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), p)));
  made.push(d);
  return d;
};

describe('createRealRootGuard is the realpathSync containment, path for path', () => {
  const root = scratch('shrk-guard-root-');
  const out = scratch('shrk-guard-out-');
  const file = (base: string, rel: string): void => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), 'x');
  };
  file(root, 'a/b/c.ts');
  file(root, 'a/b/d.ts');
  file(root, 'Case/File.ts');
  file(root, 'plain.ts');
  file(out, 'secret.ts');
  file(out, 'dir/inner.ts');
  mkdirSync(join(root, 'emptydir'));
  symlinkSync(join(out, 'secret.ts'), join(root, 'leaf-out.ts'));
  symlinkSync(join(root, 'plain.ts'), join(root, 'leaf-in.ts'));
  symlinkSync(join(out, 'dir'), join(root, 'dir-out'));
  symlinkSync(join(root, 'a'), join(root, 'dir-in'));
  symlinkSync(join(root, 'dir-in'), join(root, 'chain-dir'));
  symlinkSync(join(root, 'leaf-in.ts'), join(root, 'chain-leaf'));
  symlinkSync(join(root, 'leaf-out.ts'), join(root, 'chain-leaf-out'));
  symlinkSync(join(root, 'does-not-exist'), join(root, 'dangling'));
  symlinkSync(join(root, 'dangling'), join(root, 'dangling-chain'));
  symlinkSync('..', join(root, 'a/up'));
  symlinkSync(root, join(root, 'self'));
  symlinkSync(join(out, 'dir'), join(root, 'a/b/deep-out'));
  symlinkSync(join(root, 'a/b'), join(root, 'a/b/loop'));
  file(out, 'dir/subdir/file.ts');
  file(out, 'dir/subdir/deeper/file.ts');
  file(root, '..odd/file.ts');
  file(root, 'a/..hidden/file.ts');

  const paths = [
    'a/b/c.ts', 'a/b/d.ts', 'a', 'a/b', 'Case/File.ts', 'case/file.ts', 'CASE/FILE.TS', 'plain.ts', 'PLAIN.ts', 'emptydir',
    'leaf-out.ts', 'leaf-in.ts', 'dir-out', 'dir-out/inner.ts', 'dir-out/missing.ts', 'dir-in', 'dir-in/b/c.ts', 'chain-dir/b/c.ts',
    'chain-dir/b/c.ts/x', 'chain-leaf', 'chain-leaf-out', 'dangling', 'dangling-chain', 'dangling/x.ts', 'a/up', 'a/up/plain.ts',
    'a/up/a/b/c.ts', 'self', 'self/plain.ts', 'self/self/plain.ts', 'a/b/deep-out/inner.ts', 'dir-out/subdir/file.ts', 'dir-out/subdir/deeper/file.ts', 'dir-out/subdir', 'dir-out/subdir/missing.ts', 'a/b/deep-out/subdir/file.ts', 'chain-dir/b/../b/c.ts', '..odd/file.ts', '..odd', 'a/..hidden/file.ts', '..odd/missing.ts', 'a/b/loop/c.ts', 'a/b/loop/loop/loop/d.ts',
    'missing.ts', 'a/missing.ts', 'nope/deep/missing.ts', 'plain.ts/under', 'a/b/c.ts/../d.ts', 'a/../plain.ts', 'a/up/../x', 'dir-out/../plain.ts',
    './plain.ts', 'a//b/c.ts', 'a/./b/c.ts', '..', '../x', 'a/../../x', '', '.', '/', '/etc/hosts', 'a\\b', join(out, 'secret.ts'),
  ];

  test('every path, the same answer as the realpath rule, on a cold and on a warm cache', () => {
    const guard = createRealRootGuard(root);
    for (const pass of [1, 2]) {
      for (const p of paths) expect([pass, p, guard(p)]).toEqual([pass, p, oracle(root, p)]);
    }
    // The fixture exercises both answers.
    expect(paths.some((p) => oracle(root, p))).toBe(true);
    expect(paths.some((p) => !oracle(root, p))).toBe(true);
  });

  test('a fresh guard per path gives the same answers (no answer leans on the cache)', () => {
    for (const p of paths) expect([p, createRealRootGuard(root)(p)]).toEqual([p, oracle(root, p)]);
  });

  test('named cases: a link out is outside, a link in is inside, dangling and missing are outside', () => {
    const guard = createRealRootGuard(root);
    expect(guard('plain.ts')).toBe(true);
    expect(guard('leaf-in.ts')).toBe(true);
    expect(guard('chain-dir/b/c.ts')).toBe(true);
    expect(guard('leaf-out.ts')).toBe(false);
    expect(guard('dir-out/inner.ts')).toBe(false);
    expect(guard('chain-leaf-out')).toBe(false);
    expect(guard('dangling-chain')).toBe(false);
    expect(guard('missing.ts')).toBe(false);
    // A plain subdirectory below an out-of-root directory link is outside, not resolved lexically.
    expect(guard('dir-out/subdir/file.ts')).toBe(false);
    expect(guard('dir-out/subdir/deeper/file.ts')).toBe(false);
    expect(guard('a/b/deep-out/subdir/file.ts')).toBe(false);
    // A directory whose name merely starts with two dots is an ordinary directory, inside the root.
    expect(guard('..odd/file.ts')).toBe(true);
    expect(guard('a/..hidden/file.ts')).toBe(true);
  });
});
