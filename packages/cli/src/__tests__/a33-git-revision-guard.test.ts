import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullIndex, changedFilesSince } from '@shrkcrft/graph';
import { analyzeGraphImpact } from '@shrkcrft/impact-engine';
import { getChangedFiles, getCommitSubjects, gitShowFile, refExists } from '@shrkcrft/inspector';
import { collectChangedPathsWithNeighbors } from '../commands/smart-context.command.ts';
import { collectChangedPaths } from '../diff/collect-changed-paths.ts';

/**
 * alpha.33 WP2 review: a revision that git would read as an option
 * (`--output=<file>` makes `git diff` / `git log` / `git show` write a file)
 * is refused at every call site that passes a caller's revision to git. Each
 * case asserts that nothing was written, which is what the guard protects.
 */

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-gitrev-'));
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', private: true }));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src', 'b.ts'), "import { a } from './a';\nexport const b = a;\n");
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
  return root;
}

const written = (root: string): string[] => readdirSync(root).filter((f) => f.startsWith('pwned'));

describe('alpha.33: a revision git would read as an option is refused before git runs', () => {
  let root = '';
  const bad = (site: string): string => `--output=${join(root, `pwned-${site}.txt`)}`;
  beforeAll(() => {
    root = repo();
    buildFullIndex({ projectRoot: root });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  afterEach(() => expect(written(root)).toEqual([]));

  test('graph changedFilesSince', () => {
    expect(changedFilesSince(root, bad('graph'))).toEqual([]);
    expect(changedFilesSince(root, 'HEAD')).toEqual(['src/a.ts']);
  });
  test('impact engine gitref input (says the revision was refused)', () => {
    const analysis = analyzeGraphImpact({ kind: 'gitref', ref: bad('engine') }, { projectRoot: root });
    expect(analysis.normalizedTargets).toEqual([]);
    expect(analysis.diagnostics.some((d) => d.startsWith('refused git revision'))).toBe(true);
    expect(analyzeGraphImpact({ kind: 'gitref', ref: 'HEAD' }, { projectRoot: root }).normalizedTargets).toEqual(['file:src/a.ts']);
  });
  test('CLI collectChangedPaths', () => {
    expect(collectChangedPaths({ cwd: root, ref: bad('diff') }).isAvailable).toBe(false);
  });
  test('inspector getChangedFiles (the MCP task-context path)', () => {
    expect(getChangedFiles(root, { since: bad('changed') })).toEqual([]);
    expect(getChangedFiles(root, { since: 'HEAD' })).toEqual(['src/a.ts']);
  });
  test('inspector getCommitSubjects', () => {
    expect(getCommitSubjects(root, { since: bad('log') })).toEqual([]);
  });
  test('inspector gitShowFile', () => {
    // `git show <rev>:./<path>`: the option's file is `<value>:./<path>`, so
    // the directory it lands in is made here — without the guard git writes it.
    mkdirSync(join(root, 'show-target:.', 'src'), { recursive: true });
    expect(gitShowFile(root, `--output=${join(root, 'show-target')}`, 'src/a.ts')).toBeNull();
    expect(existsSync(join(root, 'show-target:.', 'src', 'a.ts'))).toBe(false);
    expect(gitShowFile(root, 'HEAD', 'src/a.ts')).toBe('export const a = 1;\n');
  });
  test('inspector refExists (rev-parse has no option that writes: guarded for one rule at every site)', () => {
    expect(refExists(root, bad('rev'))).toBe(false);
    expect(refExists(root, 'HEAD')).toBe(true);
  });
  test('smart-context --since', () => {
    expect(collectChangedPathsWithNeighbors(root, bad('smart'))).toEqual([]);
  });
});
