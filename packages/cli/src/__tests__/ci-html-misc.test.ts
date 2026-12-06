import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');
const CLI_MAIN = join(REPO_ROOT, 'packages/cli/src/main.ts');

function shrk(args: readonly string[], cwd: string) {
  const res = spawnSync('bun', ['run', CLI_MAIN, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout?.toString() ?? '',
    stderr: res.stderr?.toString() ?? '',
  };
}

function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-ci-html-'));
  mkdirSync(join(root, 'sharkcraft'), { recursive: true });
  mkdirSync(join(root, 'sharkcraft', 'node_modules', '@shrkcrft'), { recursive: true });
  for (const [n, t] of [
    ['config', 'packages/config'],
    ['knowledge', 'packages/knowledge'],
    ['templates', 'packages/templates'],
  ] as const) {
    spawnSync('ln', ['-s', join(REPO_ROOT, t), join(root, 'sharkcraft', 'node_modules', '@shrkcrft', n)]);
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'h', version: '0.0.0' }));
  // A lockfile (the manager's evidence) and `shrk` in the repository's own node_modules/.bin.
  writeFileSync(join(root, 'package-lock.json'), '{}');
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.bin', 'shrk'), '#!/bin/sh\nexit 0\n');
  writeFileSync(
    join(root, 'sharkcraft', 'sharkcraft.config.ts'),
    `export default { projectName: 'h', knowledgeFiles: [], ruleFiles: [], pathFiles: [], templateFiles: [], docsFiles: [] };\n`,
  );
  return root;
}

describe('shrk ci scaffold new flags', () => {
  test('--with-drift-gate adds --require-drift-clean to the quality step', () => {
    const root = makeFixture();
    const r = shrk(
      ['ci', 'scaffold', 'github-actions', '--with-quality', '--with-drift-gate'],
      root,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('require-drift-clean');
  });

  test('--with-node-compat adds the repository\'s own compat:node step', () => {
    const root = makeFixture();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'h', version: '0.0.0', scripts: { 'compat:node': 'true' } }),
    );
    const r = shrk(
      ['ci', 'scaffold', 'github-actions', '--with-node-compat'],
      root,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('npm run compat:node > node-compat.json');
  });

  test('--with-node-compat leaves the step out, and says why, when the repository has no compat:node script', () => {
    const root = makeFixture();
    const r = shrk(['ci', 'scaffold', 'github-actions', '--with-node-compat'], root);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('compat:node');
    expect(r.stderr).toContain('compat:node: nothing to run');
  });

  test('--with-safety-audit adds the safety audit step', () => {
    const root = makeFixture();
    const r = shrk(
      ['ci', 'scaffold', 'github-actions', '--with-safety-audit'],
      root,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('shrk safety audit');
  });

  // Round 11 review (intentional change): `commands doctor` maintains SharkCraft
  // itself and exits 78 outside its repository, so the step would fail every
  // consumer CI run — the flag is refused there and still applies in the tool
  // repository.
  test('--with-command-doctor adds the commands doctor step in the SharkCraft repo, and is refused elsewhere', () => {
    const own = shrk(['ci', 'scaffold', 'github-actions', '--with-command-doctor'], REPO_ROOT);
    expect(own.status).toBe(0);
    expect(own.stdout).toContain('shrk commands doctor');
    const consumer = shrk(['ci', 'scaffold', 'github-actions', '--with-command-doctor'], makeFixture());
    expect(consumer.status).toBe(2);
    expect(consumer.stderr).toContain('does not apply to this repository');
    expect(consumer.stdout).not.toContain('shrk commands doctor');
  });

  test('a --pack-paths value is quoted for the shell in the generated line (N4)', () => {
    const root = makeFixture();
    const r = shrk(
      ['ci', 'scaffold', 'github-actions', '--with-pack-tests', '--pack-paths', 'packs/a b;rm -rf x,packs/ok'],
      root,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("packs test 'packs/a b;rm -rf x' --load");
    expect(r.stdout).toContain('packs test packs/ok --load');
  });

  test('--with-pack-tests --pack-paths inserts a pack-test step per path', () => {
    const root = makeFixture();
    const r = shrk(
      [
        'ci',
        'scaffold',
        'github-actions',
        '--with-pack-tests',
        '--pack-paths',
        './packs/a,./packs/b',
      ],
      root,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('shrk packs test ./packs/a --load');
    expect(r.stdout).toContain('shrk packs test ./packs/b --load');
  });
});

describe('shrk dev report --html / dev open --html', () => {
  test('dev report --html writes final-report.html', () => {
    const root = makeFixture();
    expect(shrk(['--cwd', root, 'dev', 'start', 'cf-test'], root).status).toBe(0);
    const sessionsDir = join(root, '.sharkcraft', 'sessions');
    const id = readdirSync(sessionsDir).sort()[0]!;
    const r = shrk(['--cwd', root, 'dev', 'report', id, '--html', '--json'], root);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as { htmlPath: string };
    expect(out.htmlPath).toContain('final-report.html');
    const body = readFileSync(out.htmlPath, 'utf8');
    expect(body).toContain('<!doctype html>');
    expect(body).toContain('cf-test');
  });

  test('dev open --html writes final-report.html without state changes', () => {
    const root = makeFixture();
    shrk(['--cwd', root, 'dev', 'start', 'open-html-test'], root);
    const sessionsDir = join(root, '.sharkcraft', 'sessions');
    const id = readdirSync(sessionsDir).sort()[0]!;
    const r = shrk(['--cwd', root, 'dev', 'open', id, '--html', '--json'], root);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as { htmlPath: string };
    expect(existsSync(out.htmlPath)).toBe(true);
    // Open should not have marked the session completed.
    const state = JSON.parse(readFileSync(join(sessionsDir, id, 'session.json'), 'utf8')) as {
      phase: string;
    };
    expect(state.phase).toBe('started');
  });
});
