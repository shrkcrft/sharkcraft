import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeTestImpact, inspectSharkcraft } from '../index.ts';

/** The sibling-spec rule: a regular file whose real path is inside the real workspace root. */

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const scratch = (p: string): string => {
  const d = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), p)));
  made.push(d);
  return d;
};
function workspace(): string {
  const root = scratch('shrk-sib-');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', scripts: { test: 'bun test' } }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/foo.ts'), '');
  return root;
}
const siblings = async (cwd: string, file = 'src/foo.ts'): Promise<string[]> => {
  const inspection = await inspectSharkcraft({ cwd });
  return analyzeTestImpact(inspection, { files: [file] }).specs.map((s) => s.path);
};

describe('the sibling-spec guard', () => {
  test('a regular file inside the root is a sibling spec', async () => {
    const root = workspace();
    writeFileSync(join(root, 'src/foo.spec.ts'), '');
    expect(await siblings(root)).toEqual(['src/foo.spec.ts']);
  });

  test('a candidate that is a directory is not a spec', async () => {
    const root = workspace();
    mkdirSync(join(root, 'src/foo.spec.ts'));
    expect(await siblings(root)).toEqual([]);
  });

  test('a candidate that does not exist is not a spec', async () => {
    expect(await siblings(workspace())).toEqual([]);
  });

  test('a symlink to a file outside the root is not a spec; a symlink to a file inside is', async () => {
    const root = workspace();
    const out = scratch('shrk-sib-out-');
    writeFileSync(join(out, 'x.ts'), '');
    symlinkSync(join(out, 'x.ts'), join(root, 'src/foo.spec.ts'));
    symlinkSync(join(root, 'src/foo.ts'), join(root, 'src/foo.test.ts'));
    expect(await siblings(root)).toEqual(['src/foo.test.ts']);
  });

  test('a spec below a directory link that leaves the root is not a spec (a subdirectory, not only a leaf)', async () => {
    const root = workspace();
    const out = scratch('shrk-sib-out-');
    mkdirSync(join(out, 'sub'), { recursive: true });
    writeFileSync(join(out, 'sub/foo.spec.ts'), '');
    mkdirSync(join(root, 'src/sub'));
    writeFileSync(join(root, 'src/sub/foo.ts'), '');
    symlinkSync(out, join(root, 'tests'));
    // src/sub/foo.ts -> candidate tests/sub/foo.spec.ts, whose directory `sub` is plain but sits below the link.
    expect(await siblings(root, 'src/sub/foo.ts')).toEqual([]);
  });

  test('a workspace root reached through a symlink: the guard is made from the real root', async () => {
    const root = workspace();
    writeFileSync(join(root, 'src/foo.spec.ts'), '');
    const holder = scratch('shrk-sib-link-');
    const link = join(holder, 'ws-link');
    symlinkSync(root, link);
    const inspection = await inspectSharkcraft({ cwd: link });
    expect(realpathSync(inspection.projectRoot)).toBe(root);
    expect(inspection.projectRoot).not.toBe(root);
    expect(analyzeTestImpact(inspection, { files: ['src/foo.ts'] }).specs.map((s) => s.path)).toEqual(['src/foo.spec.ts']);
  });
});
