/**
 * `shrk tests confirm` through the real dispatcher: parsing, exit codes, the
 * gate-verb registration and the graph's content hash (alpha.33 WP5b).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { attemptDirectory, attemptReportPath, computeSelectionId, type ITestCommandIdentity } from '@shrkcrft/inspector';
import { parseArgs } from '../command-registry.ts';
import { testsConfirmCommand } from '../commands/tests-confirm.command.ts';
import { ExitCode, isGateVerb, usageExitFor } from '../exit-codes.ts';

const roots: string[] = [];
let currentRoot: string | undefined;
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  let out = '';
  let err = '';
  process.stdout.write = ((c: string | Uint8Array): boolean => ((out += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

function fixture(tests: ('passed' | 'failed')[]): { root: string; selection: string; report: string } {
  const root = realpathSync(mkdtempSync(nodePath.join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-tc-')));
  roots.push(root);
  currentRoot = root;
  const specSrc = 'it("x")';
  writeFileSync(nodePath.join(root, 'a.spec.ts'), specSrc);
  const specs = [{ path: 'a.spec.ts', sha1: createHash('sha1').update(specSrc).digest('hex') }];
  const template = ['vitest', 'run', '--outputFile={report}', 'a.spec.ts'];
  writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'fx', version: '0.0.0' }));
  const ident = (report: string): ITestCommandIdentity => ({
    index: 0,
    project: 'p',
    cwd: root,
    argv: template.map((t) => t.replace('{report}', report)),
    report,
    expectedSpecs: ['a.spec.ts'],
    template,
    confirmable: true,
  });
  const id = computeSelectionId({ workspaceRoot: root, generation: 'g1', verdict: 'pass', completenessStatus: null, specs, dependencyFiles: [], commands: [ident('{report}')] });
  const dir = attemptDirectory(root, id, 'att-1');
  mkdirSync(dir, { recursive: true });
  const report = attemptReportPath(dir, 0);
  const now = Date.now();
  const doc = {
    verdict: 'pass',
    selection: { id, createdAt: new Date(now - 2000).toISOString(), workspaceRoot: root, generation: 'g1', specs, dependencyDigest: { files: [] } },
    attempt: { id: 'att-1', createdAt: new Date(now - 1000).toISOString(), dir },
    commands: [{ index: 0, project: 'p', cwd: root, argv: template.map((t) => t.replace('{report}', report)), expectedSpecs: ['a.spec.ts'], template, report, confirmable: true }],
  };
  const selection = nodePath.join(root, 'tests-impact.json');
  writeFileSync(selection, JSON.stringify(doc));
  writeFileSync(
    report,
    JSON.stringify({
      numTotalTests: tests.length,
      numPassedTests: tests.filter((t) => t === 'passed').length,
      numFailedTests: tests.filter((t) => t === 'failed').length,
      numPendingTests: 0,
      numTodoTests: 0,
      startTime: now + 5000,
      success: !tests.includes('failed'),
      snapshot: {},
      testResults: [
        {
          name: nodePath.join(root, 'a.spec.ts'),
          status: tests.includes('failed') ? 'failed' : 'passed',
          assertionResults: tests.map((status) => ({ status, title: 't', fullName: 't', ancestorTitles: [] })),
        },
      ],
    }),
  );
  return { root, selection, report };
}

async function confirm(argv: string[], cwd?: string): Promise<{ code: number; out: string; err: string }> {
  const where = cwd ?? currentRoot;
  const all = where ? ['--cwd', where, ...argv] : argv;
  return capture(async () => (await testsConfirmCommand.run(parseArgs(['tests', 'confirm', ...all], { booleanFlags: testsConfirmCommand.booleanFlags }))) as number);
}

describe('shrk tests confirm', () => {
  test('is a gate verb: 2 survives a pipe and a bad invocation is 3', async () => {
    expect(isGateVerb('tests confirm')).toBe(true);
    expect(isGateVerb('tests impact')).toBe(false);
    expect(isGateVerb('tests')).toBe(false);
    expect(usageExitFor('tests confirm')).toBe(ExitCode.UsageError);
    expect(usageExitFor('tests impact')).toBe(2);
  });
  test('0 on a pass, with the assigned report path read', async () => {
    const f = fixture(['passed']);
    const r = await confirm(['--selection', f.selection, '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out).toMatchObject({ schema: 'sharkcraft.tests-confirm/v1', verdict: 'pass', observesProcessExit: false });
  });
  test('0 with an explicit --report equal to the assigned path, 2 with a stray one', async () => {
    const f = fixture(['passed']);
    expect((await confirm(['--selection', f.selection, '--report', f.report, '--attempt', 'att-1'])).code).toBe(0);
    expect((await confirm(['--selection', f.selection, '--report', nodePath.join(f.root, 'tests-impact.json')])).code).toBe(2);
    expect((await confirm(['--selection', f.selection, '--attempt', 'other'])).code).toBe(2);
  });
  test('1 when a test failed', async () => {
    const f = fixture(['passed', 'failed']);
    const r = await confirm(['--selection', f.selection]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('non-zero exit');
  });
  test('2 for an unreadable selection, 3 without --selection', async () => {
    const f = fixture(['passed']);
    expect((await confirm(['--selection', nodePath.join(f.root, 'missing.json')])).code).toBe(2);
    expect((await confirm([])).code).toBe(3);
  });
  test('the real graph hash agrees: an edited spec is NOT VERIFIED', async () => {
    const f = fixture(['passed']);
    writeFileSync(nodePath.join(f.root, 'a.spec.ts'), 'it("edited")');
    const r = await confirm(['--selection', f.selection, '--json']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).reasons.map((x: { code: string }) => x.code)).toContain('spec-changed');
  });
  test('B2: a selection from checkout A confirmed from checkout B is not-verified (workspace-mismatch)', async () => {
    const a = fixture(['passed']);
    const b = fixture(['passed']);
    expect((await confirm(['--selection', a.selection], a.root)).code).toBe(0);
    const r = await confirm(['--selection', a.selection, '--json'], b.root);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).reasons.map((x: { code: string }) => x.code)).toContain('workspace-mismatch');
  });
  test('B2: from a nested package directory of the same checkout the root agrees', async () => {
    const f = fixture(['passed']);
    const nested = nodePath.join(f.root, 'sub', 'pkg');
    mkdirSync(nested, { recursive: true });
    expect((await confirm(['--selection', f.selection], nested)).code).toBe(0);
  });
  test('text output strips control characters from report-derived text', async () => {
    const f = fixture(['passed']);
    const doc = JSON.parse(require('node:fs').readFileSync(f.selection, 'utf8'));
    doc.commands[0].confirmable = false;
    doc.commands[0].unconfirmableReason = 'bad\u001b[31mred\u0007';
    writeFileSync(f.selection, JSON.stringify(doc));
    const r = await confirm(['--selection', f.selection]);
    expect(r.out).not.toContain('\u001b');
    expect(r.out).not.toContain('\u0007');
    // Escaped through the one unsafe-text class (@shrkcrft/shared), so the text shows what the document holds.
    expect(r.out).toContain('bad\\u001b[31mred\\u0007');
  });
  test('a FIFO as --selection does not hang: not-verified (bounded in a child process, so a regression fails instead of blocking)', () => {
    const f = fixture(['passed']);
    const fifo = nodePath.join(f.root, 'sel.fifo');
    execFileSync('mkfifo', [fifo]);
    const script = `import { readCappedRegularFile } from '@shrkcrft/inspector';\nconsole.log(String(readCappedRegularFile(${JSON.stringify(fifo)}, 1000)));`;
    const r = spawnSync('bun', ['-e', script], { cwd: nodePath.resolve(import.meta.dir, '../..'), encoding: 'utf8', timeout: 15000 });
    expect({ timedOut: r.error !== undefined, out: r.stdout.trim() }).toEqual({ timedOut: false, out: 'undefined' });
  }, 30000);
  test('executes no project code: a config that writes a marker when imported leaves none', async () => {
    const plant = (root: string): string => {
      const marker = nodePath.join(root, 'marker.txt');
      mkdirSync(nodePath.join(root, 'sharkcraft'), { recursive: true });
      writeFileSync(
        nodePath.join(root, 'sharkcraft', 'sharkcraft.config.ts'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'imported');\nexport default {};\n`,
      );
      return marker;
    };
    // Control, on its own checkout (a module is imported once per path): the inspection does import it.
    const control = fixture(['passed']);
    const controlMarker = plant(control.root);
    await inspectSharkcraft({ cwd: control.root });
    expect(existsSync(controlMarker)).toBe(true);
    const f = fixture(['passed']);
    const marker = plant(f.root);
    expect((await confirm(['--selection', f.selection])).code).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
  test('text output also strips bidi controls and line separators', async () => {
    const f = fixture(['passed']);
    const doc = JSON.parse(require('node:fs').readFileSync(f.selection, 'utf8'));
    doc.commands[0].confirmable = false;
    // Every bidi control, the separators and the invisible characters the shared class covers.
    doc.commands[0].unconfirmableReason = 'a\u202eb\u2066c\u2028d\u2029e\u061cf\u200eg\u200fh\u200bi\ufeffj';
    writeFileSync(f.selection, JSON.stringify(doc));
    const r = await confirm(['--selection', f.selection]);
    expect(r.out).toContain('a\\u202eb\\u2066c\\u2028d\\u2029e\\u061cf\\u200eg\\u200fh\\u200bi\\ufeffj');
  });
  test('a malformed completeness block is refused at parse', async () => {
    const f = fixture(['passed']);
    const doc = JSON.parse(require('node:fs').readFileSync(f.selection, 'utf8'));
    doc.completeness = 5;
    writeFileSync(f.selection, JSON.stringify(doc));
    const r = await confirm(['--selection', f.selection, '--json']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).reasons[0]).toMatchObject({ code: 'selection-unparseable', detail: 'completeness.status is not a string' });
  });
});
