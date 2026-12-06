/**
 * `shrk tests confirm` through the real dispatcher: parsing, exit codes, the
 * gate-verb registration and the graph's content hash (alpha.33 WP5b).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { attemptDirectory, attemptReportPath, computeSelectionId } from '@shrkcrft/inspector';
import { parseArgs } from '../command-registry.ts';
import { testsConfirmCommand } from '../commands/tests-confirm.command.ts';
import { ExitCode, isGateVerb, usageExitFor } from '../exit-codes.ts';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function capture(fn: () => number): { code: number; out: string; err: string } {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  let out = '';
  let err = '';
  process.stdout.write = ((c: string | Uint8Array): boolean => ((out += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: fn(), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

function fixture(tests: ('passed' | 'failed')[]): { root: string; selection: string; report: string } {
  const root = realpathSync(mkdtempSync(nodePath.join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-tc-')));
  roots.push(root);
  const specSrc = 'it("x")';
  writeFileSync(nodePath.join(root, 'a.spec.ts'), specSrc);
  const specs = [{ path: 'a.spec.ts', sha1: createHash('sha1').update(specSrc).digest('hex') }];
  const template = ['vitest', 'run', '--outputFile={report}', 'a.spec.ts'];
  const id = computeSelectionId({ workspaceRoot: root, generation: 'g1', specs, dependencyFiles: [], commands: [{ index: 0, template }] });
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

function confirm(argv: string[]): { code: number; out: string; err: string } {
  return capture(() => testsConfirmCommand.run(parseArgs(['tests', 'confirm', ...argv], { booleanFlags: testsConfirmCommand.booleanFlags })) as number);
}

describe('shrk tests confirm', () => {
  test('is a gate verb: 2 survives a pipe and a bad invocation is 3', () => {
    expect(isGateVerb('tests confirm')).toBe(true);
    expect(isGateVerb('tests impact')).toBe(false);
    expect(isGateVerb('tests')).toBe(false);
    expect(usageExitFor('tests confirm')).toBe(ExitCode.UsageError);
    expect(usageExitFor('tests impact')).toBe(2);
  });
  test('0 on a pass, with the assigned report path read', () => {
    const f = fixture(['passed']);
    const r = confirm(['--selection', f.selection, '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out).toMatchObject({ schema: 'sharkcraft.tests-confirm/v1', verdict: 'pass', observesProcessExit: false });
  });
  test('0 with an explicit --report equal to the assigned path, 2 with a stray one', () => {
    const f = fixture(['passed']);
    expect(confirm(['--selection', f.selection, '--report', f.report, '--attempt', 'att-1']).code).toBe(0);
    expect(confirm(['--selection', f.selection, '--report', nodePath.join(f.root, 'tests-impact.json')]).code).toBe(2);
    expect(confirm(['--selection', f.selection, '--attempt', 'other']).code).toBe(2);
  });
  test('1 when a test failed', () => {
    const f = fixture(['passed', 'failed']);
    const r = confirm(['--selection', f.selection]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('non-zero exit');
  });
  test('2 for an unreadable selection, 3 without --selection', () => {
    const f = fixture(['passed']);
    expect(confirm(['--selection', nodePath.join(f.root, 'missing.json')]).code).toBe(2);
    expect(confirm([]).code).toBe(3);
  });
  test('the real graph hash agrees: an edited spec is NOT VERIFIED', () => {
    const f = fixture(['passed']);
    writeFileSync(nodePath.join(f.root, 'a.spec.ts'), 'it("edited")');
    const r = confirm(['--selection', f.selection, '--json']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).reasons.map((x: { code: string }) => x.code)).toContain('spec-changed');
  });
});
