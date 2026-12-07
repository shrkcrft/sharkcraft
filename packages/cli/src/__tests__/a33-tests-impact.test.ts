import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex, GraphStore } from '@shrkcrft/graph';
import { parseArgs } from '../command-registry.ts';
import { testsImpactCommand, testsMissingCommand } from '../commands/tests.command.ts';

/**
 * alpha.33 WP4 — `tests impact` and `tests missing` over the one read path
 * (V7.1–V7.6: one JSON document on stdout, the refresh notice on stderr,
 * byte-identical reruns, structured status for every unusable index).
 */

const roots: string[] = [];
afterEach(() => {
  delete process.env['SHRK_GRAPH_READ_BUDGET_MS'];
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-tests-impact-'));
  roots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    'src/lonely.ts': 'export const l = 1;\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

async function run(
  handler: typeof testsImpactCommand,
  root: string,
  argv: string[],
): Promise<{ exit: number; stdout: string; stderr: string }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stdout += s), true);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stderr += s), true);
  try {
    const args = parseArgs(['--cwd', root, ...argv], { booleanFlags: handler.booleanFlags ?? new Set() });
    const exit = await handler.run(args);
    return { exit, stdout, stderr };
  } finally {
    (process.stdout as unknown as { write: typeof out }).write = out;
    (process.stderr as unknown as { write: typeof err }).write = err;
  }
}

describe('alpha.33 tests impact (CLI)', () => {
  test('V7.1: success with --json is one v2 document, verdict pass, exit 0', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    const doc = JSON.parse(r.stdout);
    expect(r.exit).toBe(0);
    expect(doc.schema).toBe('sharkcraft.test-impact/v2');
    expect(doc.verdict).toBe('pass');
    expect(doc.index.state).toBe('current');
    expect(doc.specs.map((s: { path: string }) => s.path)).toEqual(['src/b.spec.ts']);
    // No testCommands template is configured: the selection is made, but nothing targeted can run it.
    expect(doc.selection.specs.map((s: { path: string }) => s.path)).toEqual(['src/b.spec.ts']);
    expect(doc.commands).toEqual([]);
    expect(doc.uncommanded).toMatchObject([{ project: 'demo', code: 'no-template' }]);
  });

  test('V7.2: a refresh notice goes to stderr only; the document says refreshed', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    await new Promise((res) => setTimeout(res, 20));
    writeFileSync(join(root, 'src/lonely.ts'), 'export const l = 2;\n');
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    expect(r.stderr).toContain('refreshed');
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    const doc = JSON.parse(r.stdout);
    expect(doc.index.state).toBe('refreshed');
    expect(doc.verdict).toBe('pass');
  });

  test('V7.3: two runs on equal trees are byte-identical apart from the attempt and the selection time', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const one = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    const two = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    // The volatile fields (the selection's and the attempt's time, the attempt id and directory) differ; the rest is byte-identical.
    const stable = (s: string): string => {
      const d = JSON.parse(s);
      delete d.selection.createdAt;
      delete d.attempt;
      return JSON.stringify(d);
    };
    expect(stable(two.stdout)).toBe(stable(one.stdout));
    expect(JSON.parse(two.stdout).selection.id).toBe(JSON.parse(one.stdout).selection.id);
    const t1 = await run(testsImpactCommand, root, ['--files', 'src/a.ts']);
    const t2 = await run(testsImpactCommand, root, ['--files', 'src/a.ts']);
    const noAttempt = (t: string): string => t.replace(/^Attempt: .*$/m, 'Attempt: <volatile>');
    expect(noAttempt(t2.stdout)).toBe(noAttempt(t1.stdout));
  });

  test('V7.4: a missing index is a v2 document with index.state missing, file-name, NOT VERIFIED, exit 2', async () => {
    const root = project();
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    const doc = JSON.parse(r.stdout);
    expect(r.exit).toBe(2);
    expect(doc.index.state).toBe('missing');
    expect(doc.analysis.method).toBe('file-name');
    expect(doc.verdict).toBe('not-verified');
    expect(r.stdout).not.toContain('Error:');
    expect(r.stdout.trim().split('\n').length).toBeGreaterThan(0);
  });

  test('V7.5: a corrupt store is a v2 document with index.state corrupt, exit 2, no stack trace on stdout', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const ref = new GraphStore(root).current()!;
    const nodesDir = join(ref.dir, 'nodes');
    const file = readdirSync(nodesDir).find((f) => f.endsWith('.jsonl'))!;
    appendFileSync(join(nodesDir, file), '{not json\n');
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json', '--no-refresh']);
    const doc = JSON.parse(r.stdout);
    expect(r.exit).toBe(2);
    expect(doc.index.state).toBe('corrupt');
    expect(doc.verdict).toBe('not-verified');
    expect(r.stdout).not.toMatch(/\n\s+at \S+/);
    expect(r.stdout.trim().split('\n').length).toBe(1);
  });

  test('V7.6: a refresh that cannot finish in time is refresh-timed-out, NOT VERIFIED, exit 2, nothing written', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    await new Promise((res) => setTimeout(res, 20));
    writeFileSync(join(root, 'src/lonely.ts'), 'export const l = 3;\n');
    const before = new GraphStore(root).current()!.seq;
    process.env['SHRK_GRAPH_READ_BUDGET_MS'] = '1';
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json']);
    const doc = JSON.parse(r.stdout);
    expect(r.exit).toBe(2);
    expect(doc.index.state).toBe('refresh-timed-out');
    expect(doc.verdict).toBe('not-verified');
    expect(new GraphStore(root).current()!.seq).toBe(before);
  });

  test('--no-refresh on a drifted tree answers NOT VERIFIED (stale) and writes nothing', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    await new Promise((res) => setTimeout(res, 20));
    writeFileSync(join(root, 'src/lonely.ts'), 'export const l = 4;\n');
    const before = new GraphStore(root).current()!.seq;
    const r = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--json', '--no-refresh']);
    const doc = JSON.parse(r.stdout);
    expect(r.exit).toBe(2);
    expect(doc.index.state).toBe('stale');
    expect(doc.index.behind).toBe(1);
    expect(doc.verdict).toBe('not-verified');
    expect(new GraphStore(root).current()!.seq).toBe(before);
  });

  test('the text of an empty complete selection says it is no verification, and names the whole-suite command', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const r = await run(testsImpactCommand, root, ['--files', 'src/lonely.ts']);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain('never authorizes skipping verification');
    expect(r.stdout).toContain('Whole-suite test command (not a targeted one, not confirmable): $ ');
    expect(r.stdout).toContain('test');
  });

  test('--limit shapes the text only; the JSON carries every spec', async () => {
    const root = project();
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(root, `src/s${i}.spec.ts`), "import { a } from './a';\nvoid a;\n");
    }
    buildFullIndex({ projectRoot: root });
    const text = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--limit', '2']);
    expect(text.stdout).toContain('more (all of them in --json)');
    const json = await run(testsImpactCommand, root, ['--files', 'src/a.ts', '--limit', '2', '--json']);
    expect(JSON.parse(json.stdout).specs.length).toBe(6);
  });

  test('tests missing lists an expected spec only for an input with none named after it', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const r = await run(testsMissingCommand, root, ['--files', 'src/b.ts,src/lonely.ts', '--json']);
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['tests/lonely.spec.ts']);
    expect(doc.verdict).toBe('pass');
  });
});
