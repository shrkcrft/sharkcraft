import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OwningProjectSource, resolveOwningProject } from '../index.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'shrk-owner-')));
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'shrk-owner-outside-')));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function put(rel: string, content = ''): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

put('package.json', JSON.stringify({ name: 'the-root' }));
// both files in one directory: one project, named by project.json first
put('libs/both/project.json', JSON.stringify({ name: 'both-nx' }));
put('libs/both/package.json', JSON.stringify({ name: '@x/both-pkg' }));
put('libs/both/src/a.ts');
// project.json without a name, package.json with one
put('libs/named/project.json', JSON.stringify({}));
put('libs/named/package.json', JSON.stringify({ name: '@x/named' }));
put('libs/named/src/b.ts');
// package.json only
put('packages/core/package.json', JSON.stringify({ name: '@x/core' }));
put('packages/core/src/c.ts');
// nested: a package inside an Nx project owns its own files
put('libs/outer/project.json', JSON.stringify({ name: 'outer' }));
put('libs/outer/src/d.ts');
put('libs/outer/inner/package.json', JSON.stringify({ name: '@x/inner' }));
put('libs/outer/inner/e.ts');
// a directory with neither, under none
put('tools/script.ts');
// a project with no name anywhere is named by its directory
put('libs/anon/project.json', '{ not json');
put('libs/anon/f.ts');

describe('resolveOwningProject (V3.6)', () => {
  test('a directory with project.json and package.json is one project named by project.json', () => {
    const p = resolveOwningProject(root, 'libs/both/src/a.ts');
    expect(p).toMatchObject({ name: 'both-nx', root: 'libs/both', source: OwningProjectSource.ProjectJson });
  });
  test('an unnamed project.json falls back to the package.json name', () => {
    expect(resolveOwningProject(root, 'libs/named/src/b.ts')?.name).toBe('@x/named');
  });
  test('a package.json project', () => {
    expect(resolveOwningProject(root, 'packages/core/src/c.ts')).toMatchObject({
      name: '@x/core',
      root: 'packages/core',
      source: OwningProjectSource.PackageJson,
    });
  });
  test('nested projects (AD-9, two passes): project.json first, so Nx owns a file under a nested package.json', () => {
    expect(resolveOwningProject(root, 'libs/outer/src/d.ts')?.name).toBe('outer');
    expect(resolveOwningProject(root, 'libs/outer/inner/e.ts')?.name).toBe('outer');
  });

  test('nested package.json files without any project.json: the nearest package.json', () => {
    put('pkgs/a/package.json', JSON.stringify({ name: 'a' }));
    put('pkgs/a/b/package.json', JSON.stringify({ name: 'b' }));
    put('pkgs/a/b/f.ts');
    expect(resolveOwningProject(root, 'pkgs/a/b/f.ts')?.name).toBe('b');
  });
  test('a file under none belongs to the workspace root, named by its package.json', () => {
    expect(resolveOwningProject(root, 'tools/script.ts')).toMatchObject({
      name: 'the-root',
      root: '.',
      source: OwningProjectSource.WorkspaceRoot,
    });
    expect(resolveOwningProject(root, 'package.json')?.source).toBe(OwningProjectSource.WorkspaceRoot);
  });
  test('absolute paths, directories, and paths that do not exist', () => {
    expect(resolveOwningProject(root, join(root, 'libs/both'))?.name).toBe('both-nx');
    expect(resolveOwningProject(root, 'packages/core/src/not-yet.ts')?.name).toBe('@x/core');
  });
  test('an unreadable project.json names the project by its directory', () => {
    expect(resolveOwningProject(root, 'libs/anon/f.ts')?.name).toBe('anon');
  });
  test('a symlinked directory that leaves the root is not read through (N5)', () => {
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: 'elsewhere' }));
    symlinkSync(outside, join(root, 'linked-out'));
    expect(resolveOwningProject(root, 'linked-out/x.ts')).toBeNull();
    expect(resolveOwningProject(root, 'linked-out')).toBeNull();
  });

  test('a symlink that stays inside the root resolves to the project it points into', () => {
    symlinkSync(join(root, 'packages/core'), join(root, 'alias-core'));
    expect(resolveOwningProject(root, 'alias-core/src/c.ts')?.name).toBe('@x/core');
  });

  test('a path outside the workspace has no owner', () => {
    expect(resolveOwningProject(root, '../elsewhere/x.ts')).toBeNull();
  });
});
