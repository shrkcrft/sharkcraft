/**
 * `tests confirm` engine tests over synthetic selections, attempts and reports
 * (alpha.33 WP5b). Plan V5.1–V5.5, V15.1–V15.16 (V15.5 = not-verified,
 * `report-missing`) and the section 21.4 cases.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  attemptDirectory,
  attemptReportPath,
  computeSelectionId,
  confirmTests,
  detectTestReportFormat,
  ETestReportFormat,
  parseTestReportText,
  readCappedRegularFile,
  selectionIdPayload,
  testsConfirmExitCode,
  type ITestCommandIdentity,
  type ITestsConfirmOutput,
  type TestStatus,
} from '../index.ts';

const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const sha1OfFile = (p: string): string | undefined => {
  try {
    return sha1(require('node:fs').readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};

interface IFileSpec {
  readonly name: string;
  readonly tests: readonly TestStatus[];
  readonly status?: 'passed' | 'failed';
}

function reportJson(files: readonly IFileSpec[], startTime: number, format: 'vitest' | 'jest' = 'vitest'): string {
  const all = files.flatMap((f) => f.tests);
  const count = (...s: TestStatus[]): number => all.filter((t) => s.includes(t)).length;
  const doc: Record<string, unknown> = {
    numTotalTestSuites: files.length,
    numPassedTestSuites: files.filter((f) => (f.status ?? 'passed') === 'passed').length,
    numFailedTestSuites: files.filter((f) => f.status === 'failed').length,
    numPendingTestSuites: 0,
    numTotalTests: all.length,
    numPassedTests: count('passed'),
    numFailedTests: count('failed'),
    numPendingTests: count('skipped', 'pending'),
    numTodoTests: count('todo'),
    startTime,
    success: count('failed') === 0,
    testResults: files.map((f) => ({
      assertionResults: f.tests.map((status, i) => ({ ancestorTitles: [], fullName: `t${i}`, status, title: `t${i}` })),
      startTime,
      endTime: startTime + 5,
      status: f.status ?? (f.tests.includes('failed') ? 'failed' : 'passed'),
      message: '',
      name: f.name,
    })),
  };
  if (format === 'vitest') doc['snapshot'] = { added: 0, failure: false, filesAdded: 0, unchecked: 0 };
  else {
    doc['wasInterrupted'] = false;
    doc['numRuntimeErrorTestSuites'] = 0;
  }
  return JSON.stringify(doc);
}

interface IWorld {
  readonly root: string;
  readonly now: number;
  /** The selection document as JSON text (mutate `doc` before `text()` for variants). */
  doc: any;
  specAbs(name: string): string;
  report(commandIndex: number): string;
  writeReport(commandIndex: number, files: readonly IFileSpec[], startTime?: number, format?: 'vitest' | 'jest'): void;
  confirm(extra?: { attemptId?: string; reportPaths?: string[]; now?: number }): ITestsConfirmOutput;
  /** Recompute the id and the attempt paths after `doc` was edited on purpose (the edit is then well-formed). */
  reseal(): void;
}

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

/**
 * Two specs (`a.spec.ts`, `b.spec.ts`), one imported source, and by default ONE
 * command expecting both. `split: true` builds two commands, one spec each.
 */
function world(opts: { split?: boolean; attemptId?: string; specs?: string[] } = {}): IWorld {
  const base = process.env['TMPDIR'] ?? tmpdir();
  const root = realpathSync(mkdtempSync(nodePath.join(base, 'shrk-confirm-')));
  roots.push(root);
  const specs = opts.specs ?? ['a.spec.ts', 'b.spec.ts'];
  for (const s of specs) writeFileSync(nodePath.join(root, s), `test ${s}`);
  writeFileSync(nodePath.join(root, 'dep.ts'), 'export const dep = 1;');
  const now = Date.now();
  const attemptId = opts.attemptId ?? 'attempt-1';
  const groups = opts.split ? specs.map((s) => [s]) : [specs];
  const specEntries = specs.map((s) => ({ path: s, sha1: sha1(`test ${s}`) }));
  const depFiles = [{ path: 'dep.ts', sha1: sha1('export const dep = 1;') }];
  const templates = groups.map((_, i) => ({ index: i, template: ['vitest', 'run', '--outputFile={report}', ...(groups[i] ?? [])] }));
  const generation = 'gen-1';
  const identity = (report: (i: number) => string): ITestCommandIdentity[] =>
    groups.map((g, i) => ({
      index: i,
      project: 'p',
      cwd: root,
      argv: (templates[i]?.template ?? []).map((t) => t.replace('{report}', report(i))),
      report: report(i),
      expectedSpecs: g,
      template: templates[i]?.template ?? [],
      confirmable: true,
    }));
  const id = computeSelectionId({ workspaceRoot: root, generation, verdict: 'pass', completenessStatus: 'complete', specs: specEntries, dependencyFiles: depFiles, commands: identity(() => '{report}') });
  let dir = attemptDirectory(root, id, attemptId);
  const doc: any = {
    verdict: 'pass',
    completeness: { status: 'complete' },
    selection: {
      id,
      createdAt: new Date(now - 2000).toISOString(),
      workspaceRoot: root,
      generation,
      specs: specEntries,
      dependencyDigest: { files: depFiles },
    },
    attempt: { id: attemptId, createdAt: new Date(now - 1000).toISOString(), dir },
    commands: groups.map((g, i) => ({
      index: i,
      project: 'p',
      cwd: root,
      argv: ['vitest', 'run', `--outputFile=${attemptReportPath(dir, i)}`, ...g],
      expectedSpecs: g,
      template: templates[i]?.template ?? [],
      report: attemptReportPath(dir, i),
      confirmable: true,
    })),
  };
  mkdirSync(dir, { recursive: true });
  const w: IWorld = {
    root,
    now,
    doc,
    specAbs: (n) => nodePath.join(root, n),
    report: (i) => attemptReportPath(dir, i),
    reseal() {
      const d = w.doc;
      const cmds: ITestCommandIdentity[] = d.commands.map((c: any) => ({ ...c, argv: c.argv.map((a: string) => a.split(c.report).join('{report}')), report: '' }));
      const newId = computeSelectionId({
        workspaceRoot: root,
        generation: d.selection.generation,
        verdict: d.verdict,
        completenessStatus: d.completeness?.status ?? null,
        specs: d.selection.specs,
        dependencyFiles: d.selection.dependencyDigest.files,
        commands: cmds,
      });
      const oldDir = dir;
      dir = attemptDirectory(root, newId, attemptId);
      mkdirSync(dir, { recursive: true });
      d.selection.id = newId;
      d.attempt.dir = dir;
      for (const c of d.commands) {
        const newReport = attemptReportPath(dir, c.index);
        c.argv = c.argv.map((a: string) => a.split(c.report).join(newReport));
        c.report = newReport;
      }
      void oldDir;
    },
    writeReport(i, files, startTime = now + 5000, format = 'vitest') {
      const withAbs = files.map((f) => ({ ...f, name: nodePath.isAbsolute(f.name) ? f.name : nodePath.join(root, f.name) }));
      writeFileSync(attemptReportPath(dir, i), reportJson(withAbs, startTime, format));
    },
    confirm(extra = {}) {
      return confirmTests({ selectionText: JSON.stringify(w.doc), sha1OfFile, workspaceRoot: root, ...extra });
    },
  };
  return w;
}

const PASS = (name: string): IFileSpec => ({ name, tests: ['passed', 'passed'] });

describe('selection identity and attempt paths', () => {
  const cmd = {
    index: 0,
    project: 'p',
    cwd: '/w',
    argv: ['x', '--out=/w/.sharkcraft/r/0.json', 'a'],
    report: '/w/.sharkcraft/r/0.json',
    expectedSpecs: ['a', 'b'],
    template: ['x', '--out={report}', 'a'],
    confirmable: true,
  };
  const input = {
    workspaceRoot: '/w',
    generation: 'g',
    verdict: 'pass',
    completenessStatus: 'complete',
    specs: [{ path: 'b', sha1: '2' }, { path: 'a', sha1: '1' }],
    dependencyFiles: [{ path: 'd2', sha1: '4' }, { path: 'd1', sha1: '3' }],
    commands: [cmd],
  };
  it('is independent of input order and of report paths, and covers every identity field', () => {
    const id = computeSelectionId(input);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(computeSelectionId({ ...input, specs: [...input.specs].reverse(), dependencyFiles: [...input.dependencyFiles].reverse() })).toBe(id);
    // The report path is written back as {report}: another report path, same id.
    expect(computeSelectionId({ ...input, commands: [{ ...cmd, report: '/w/.sharkcraft/other/0.json', argv: ['x', '--out=/w/.sharkcraft/other/0.json', 'a'] }] })).toBe(id);
    expect(selectionIdPayload(input)).toContain('{report}');
    for (const change of [
      { workspaceRoot: '/x' },
      { generation: 'h' },
      { verdict: 'not-verified' },
      { completenessStatus: 'partial' },
      { specs: [{ path: 'a', sha1: '9' }, { path: 'b', sha1: '2' }] },
      { dependencyFiles: [{ path: 'd1', sha1: '9' }] },
      { commands: [{ ...cmd, template: ['y', '--out={report}', 'a'] }] },
      { commands: [{ ...cmd, argv: ['x', '--out=/w/.sharkcraft/r/0.json', 'a', '--extra'] }] },
      { commands: [{ ...cmd, cwd: '/elsewhere' }] },
      { commands: [{ ...cmd, project: 'q' }] },
      { commands: [{ ...cmd, expectedSpecs: ['a'] }] },
      { commands: [{ ...cmd, confirmable: false }] },
    ]) {
      expect(computeSelectionId({ ...input, ...change })).not.toBe(id);
    }
  });
  it('computes attempt paths without creating anything', () => {
    const dir = attemptDirectory('/nonexistent-root', 'sel', 'att');
    expect(dir).toBe('/nonexistent-root/.sharkcraft/reports/tests/sel/att/');
    expect(attemptReportPath(dir, 3)).toBe('/nonexistent-root/.sharkcraft/reports/tests/sel/att/3.json');
  });
});

describe('report parsers', () => {
  it('detects and parses Vitest JSON and Jest JSON, and refuses anything else', () => {
    const v = reportJson([PASS('/x/a.spec.ts')], 1);
    const j = reportJson([PASS('/x/a.spec.ts')], 1, 'jest');
    expect(detectTestReportFormat(JSON.parse(v))).toBe(ETestReportFormat.VitestJson);
    expect(detectTestReportFormat(JSON.parse(j))).toBe(ETestReportFormat.JestJson);
    expect(parseTestReportText(v).ok).toBe(true);
    expect(parseTestReportText(j).ok).toBe(true);
    const bare = JSON.parse(v);
    delete bare.snapshot;
    expect(parseTestReportText(JSON.stringify(bare))).toMatchObject({ ok: false, code: 'report-format-unsupported' });
    expect(parseTestReportText('{"tests":[]}')).toMatchObject({ ok: false, code: 'report-format-unsupported' });
    expect(parseTestReportText('not json')).toMatchObject({ ok: false, code: 'report-unparseable' });
  });
  it('treats todo and skipped as pending in the counters, and refuses inconsistent ones', () => {
    const doc = JSON.parse(reportJson([{ name: '/x/a.spec.ts', tests: ['passed', 'skipped', 'todo', 'pending'] }], 1));
    expect(parseTestReportText(JSON.stringify(doc)).ok).toBe(true);
    doc.numPassedTests = 9;
    expect(parseTestReportText(JSON.stringify(doc))).toMatchObject({ ok: false, code: 'report-counters-inconsistent' });
  });
});

describe('tests confirm: V5.1–V5.5', () => {
  it('V5.1 every expected spec ran: pass', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('pass');
    expect(r.reasons).toEqual([]);
    expect(testsConfirmExitCode(r.verdict)).toBe(0);
    expect(r.observesProcessExit).toBe(false);
  });
  it('V5.2 a report with 0 files (the passWithNoTests case): fail, both specs missing', () => {
    const w = world();
    w.writeReport(0, []);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.execution.missing.map((m) => m.spec)).toEqual(['a.spec.ts', 'b.spec.ts']);
    expect(testsConfirmExitCode(r.verdict)).toBe(1);
  });
  it('V5.3 1 of 2 expected specs (the measured mixed case): fail, naming the missing one', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.execution.missing).toEqual([{ command: 0, spec: 'b.spec.ts' }]);
  });
  it('V5.4 unknown format, unreadable report: not-verified', () => {
    const w = world();
    writeFileSync(w.report(0), JSON.stringify({ some: 'tap-converted' }));
    const unknown = w.confirm();
    expect(unknown.verdict).toBe('not-verified');
    expect(unknown.reasons.map((x) => x.code)).toContain('report-format-unsupported');
    writeFileSync(w.report(0), '\u0000not json');
    expect(w.confirm().reasons.map((x) => x.code)).toContain('report-unparseable');
    expect(testsConfirmExitCode(w.confirm().verdict)).toBe(2);
  });
  it('V5.5 several reports for one selection are combined', () => {
    const w = world({ split: true });
    w.writeReport(0, [PASS('a.spec.ts')]);
    w.writeReport(1, [PASS('b.spec.ts')], undefined, 'jest');
    const r = w.confirm();
    expect(r.verdict).toBe('pass');
    expect(r.evidence.reports.map((e) => e.format)).toEqual(['vitest-json', 'jest-json']);
  });
});

describe('tests confirm: V15.1–V15.16', () => {
  it('V15.1 all passed: pass', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    expect(w.confirm().verdict).toBe('pass');
  });
  it('V15.2 some failed: fail (outcome)', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'b.spec.ts', tests: ['passed', 'failed'] }]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.outcome.result).toBe('fail');
    expect(r.execution.result).toBe('pass');
    expect(r.outcome.failed).toEqual([{ command: 0, spec: 'b.spec.ts', kind: 'test-failed', failedTests: 1 }]);
  });
  it('V15.2b a suite error with no tests fails the outcome', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'b.spec.ts', tests: [], status: 'failed' }]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.outcome.failed[0]).toMatchObject({ spec: 'b.spec.ts', kind: 'suite-error' });
    expect(r.execution.notExecuted).toEqual([]);
  });
  it('V15.3 only skipped, pending or todo tests: fail (not-executed)', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'b.spec.ts', tests: ['skipped', 'todo', 'pending'] }]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.execution.notExecuted).toEqual([{ command: 0, spec: 'b.spec.ts' }]);
  });
  it('V15.4 empty selection: not-verified (empty-selection)', () => {
    const w = world();
    w.doc.selection.specs = [];
    w.doc.commands = [];
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('empty-selection');
  });
  it('V15.5 an assigned report that does not exist: not-verified (report-missing), per 21.4', () => {
    const w = world();
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('report-missing');
    expect(r.execution.result).toBe('not-verified');
    expect(r.outcome.result).toBe('not-verified');
  });
  it('V15.6 a malformed report: not-verified', () => {
    const w = world();
    writeFileSync(w.report(0), '{"numTotalTests": ');
    expect(w.confirm().verdict).toBe('not-verified');
  });
  it('V15.7 a report from before the attempt: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], w.now - 3_600_000);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('report-before-attempt');
  });
  it('V15.8 a report from another checkout: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('/elsewhere/checkout/a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('report-file-outside-workspace');
  });
  it('V15.9 a spec changed after the report: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    writeFileSync(w.specAbs('a.spec.ts'), 'edited later');
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('spec-changed');
  });
  it('V15.9b a spec touched after the run started with the same bytes: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const later = new Date(w.now + 60_000);
    utimesSync(w.specAbs('a.spec.ts'), later, later);
    expect(w.confirm().reasons.map((x) => x.code)).toContain('spec-changed');
  });
  it('V15.10 duplicate report entries count once', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('pass');
    expect(r.execution.missing).toEqual([]);
    expect(r.outcome.conflicting).toEqual([]);
    expect(r.extraSpecs).toEqual([]);
  });
  it('V15.11 conflicting results for one spec: fail (conflicting-results)', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'a.spec.ts', tests: ['failed'] }, PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.outcome.conflicting).toEqual([{ spec: 'a.spec.ts', commands: [0] }]);
    expect(r.reasons.map((x) => x.code)).toContain('conflicting-results');
  });
  it('V15.11b two reports disagreeing about one spec: fail (conflicting-results)', () => {
    const w = world({ split: true });
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    w.writeReport(1, [{ name: 'b.spec.ts', tests: ['failed'] }]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.outcome.conflicting).toEqual([{ spec: 'b.spec.ts', commands: [0, 1] }]);
  });
  it('V15.12 inconsistent counters: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const doc = JSON.parse(require('node:fs').readFileSync(w.report(0), 'utf8'));
    doc.numFailedTests = 3;
    writeFileSync(w.report(0), JSON.stringify(doc));
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('report-counters-inconsistent');
  });
  it('V15.13 relative and absolute report paths are both accepted when the real paths match', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const rel = nodePath.relative(process.cwd(), w.report(0));
    expect(w.confirm({ reportPaths: [w.report(0)] }).verdict).toBe('pass');
    expect(w.confirm({ reportPaths: [nodePath.resolve(rel)] }).verdict).toBe('pass');
    expect(w.confirm({ reportPaths: [`${w.root}/./${nodePath.relative(w.root, w.report(0))}`] }).verdict).toBe('pass');
  });
  it('V15.14 a partial selection fully executed: execution and outcome pass, the verdict is not-verified through the selection', () => {
    const w = world();
    w.doc.verdict = 'not-verified';
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.execution.result).toBe('pass');
    expect(r.outcome.result).toBe('pass');
    expect(r.selection.result).toBe('not-verified');
    expect(r.verdict).toBe('not-verified');
  });
  it('V15.15 a project-wide command whose discovery missed a spec: fail (missing)', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('unrelated.spec.ts')]);
    writeFileSync(w.specAbs('unrelated.spec.ts'), 'x');
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.execution.missing).toEqual([{ command: 0, spec: 'b.spec.ts' }]);
  });
  it('V15.16 a report at a path the attempt did not assign: not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const stray = nodePath.join(w.root, 'stray.json');
    writeFileSync(stray, require('node:fs').readFileSync(w.report(0)));
    const r = w.confirm({ reportPaths: [stray] });
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('report-not-assigned');
  });
});

describe('tests confirm: section 21.4', () => {
  it('a success, then a failed rerun that wrote no report: confirm alone passes; the exit-status rule is stated', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    // The rerun failed (non-zero exit) and wrote nothing: the earlier report is still there.
    const r = w.confirm();
    expect(r.verdict).toBe('pass');
    expect(r.observesProcessExit).toBe(false);
    expect(r.processExitRule).toContain('non-zero exit');
    expect(r.trustBoundary).not.toContain('genuine');
  });
  it('a success, then an interrupted rerun: an interrupted run left no readable report', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    writeFileSync(w.report(0), '{"numTotalTestSuites": 2, "testResu');
    expect(w.confirm().verdict).toBe('not-verified');
  });
  it('two concurrent attempts never share a path and are judged separately', () => {
    const a = world({ attemptId: 'att-A' });
    const b = world({ attemptId: 'att-B' });
    expect(a.report(0)).not.toBe(b.report(0));
    a.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    expect(a.confirm().verdict).toBe('pass');
    expect(b.confirm().verdict).toBe('not-verified');
    // Asking for one attempt with the other's id is refused.
    expect(a.confirm({ attemptId: 'att-B' }).reasons.map((x) => x.code)).toContain('attempt-mismatch');
    expect(a.confirm({ attemptId: 'att-A' }).verdict).toBe('pass');
  });
  it('a report left by an earlier attempt at an assigned path is rejected by its startTime', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], w.now - 10 * 60_000);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.evidence.reports[0]?.reasons).toContain('report-before-attempt');
  });
  it('an imported source changed after the run: sources-changed', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    writeFileSync(nodePath.join(w.root, 'dep.ts'), 'export const dep = 2;');
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.map((x) => x.code)).toContain('sources-changed');
  });
  it('an imported source touched after the run started (same bytes): sources-changed', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const later = new Date(w.now + 60_000);
    utimesSync(nodePath.join(w.root, 'dep.ts'), later, later);
    expect(w.confirm().reasons.map((x) => x.code)).toContain('sources-changed');
  });
  it('a failing extra spec fails the outcome; an extra spec is not judged for completeness', () => {
    const w = world();
    writeFileSync(w.specAbs('extra.spec.ts'), 'x');
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts'), PASS('extra.spec.ts')]);
    const ok = w.confirm();
    expect(ok.verdict).toBe('pass');
    expect(ok.extraSpecs).toEqual([{ command: 0, spec: 'extra.spec.ts', status: 'passed' }]);
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts'), { name: 'extra.spec.ts', tests: ['failed'] }]);
    const bad = w.confirm();
    expect(bad.verdict).toBe('fail');
    expect(bad.outcome.failed).toEqual([{ command: 0, spec: 'extra.spec.ts', kind: 'test-failed', failedTests: 1 }]);
    expect(bad.extraSpecs[0]?.status).toBe('failed');
  });
  it('completeness is judged per command against its own report', () => {
    const w = world({ split: true });
    // Command 1's spec appears only in command 0's report: still missing for command 1.
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    w.writeReport(1, [PASS('a.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('fail');
    expect(r.execution.missing).toEqual([{ command: 1, spec: 'b.spec.ts' }]);
    expect(r.extraSpecs).toEqual([
      { command: 0, spec: 'b.spec.ts', status: 'passed' },
      { command: 1, spec: 'a.spec.ts', status: 'passed' },
    ]);
  });
  it('an unconfirmable command makes the selection not-verified, with its reason', () => {
    const w = world();
    w.doc.commands[0].confirmable = false;
    w.doc.commands[0].unconfirmableReason = 'the builder cannot write a report';
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.find((x) => x.code === 'command-unconfirmable')?.detail).toContain('cannot write a report');
  });
  it('refuses a document whose id does not match its content, or from another checkout', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    w.doc.selection.generation = 'gen-2';
    expect(w.confirm().reasons.map((x) => x.code)).toContain('selection-id-mismatch');
    const other = world();
    other.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    expect(confirmTests({ selectionText: JSON.stringify(other.doc), sha1OfFile, workspaceRoot: w.root }).reasons.map((x) => x.code)).toContain('workspace-mismatch');
  });
  it('an unreadable or unparseable selection is not-verified', () => {
    expect(confirmTests({ selectionText: undefined, sha1OfFile }).verdict).toBe('not-verified');
    const r = confirmTests({ selectionText: '{"verdict":"pass"}', sha1OfFile });
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons[0]?.code).toBe('selection-unparseable');
    expect(r.selectionId).toBeNull();
  });
  it('reads files and runs nothing: it creates no directory', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const before = require('node:fs').readdirSync(nodePath.dirname(nodePath.dirname(w.report(0))));
    w.confirm();
    expect(require('node:fs').readdirSync(nodePath.dirname(nodePath.dirname(w.report(0))))).toEqual(before);
  });
});

describe('tests confirm: determinism', () => {
  function stripVolatile(o: ITestsConfirmOutput): unknown {
    return JSON.parse(
      JSON.stringify(o, (k, v) => (k === 'path' && typeof v === 'string' && v.includes('.sharkcraft') ? undefined : k === 'startTime' || k === 'attemptId' ? undefined : v)),
    );
  }
  it('the same inputs give byte-identical JSON; two attempts agree once volatile fields are removed', () => {
    const run = (attemptId: string): { raw: string; stripped: string } => {
      const w = world({ attemptId });
      w.writeReport(0, [PASS('b.spec.ts'), { name: 'a.spec.ts', tests: ['passed', 'failed'] }]);
      const r = w.confirm();
      return { raw: JSON.stringify(w.confirm()) === JSON.stringify(r) ? 'same' : 'differs', stripped: JSON.stringify(stripVolatile(r)) };
    };
    const first = run('att-1');
    const second = run('att-2');
    expect(first.raw).toBe('same');
    // Selection ids differ by root (each world has its own temp root); everything else is equal.
    const norm = (s: string): string => s.replace(/"selectionId":"[0-9a-f]{64}"/, '"selectionId":"X"').replace(/shrk-confirm-[A-Za-z0-9]+/g, 'ROOT');
    expect(norm(first.stripped)).toBe(norm(second.stripped));
  });
});

describe('tests confirm: review fixes', () => {
  const codes = (r: ITestsConfirmOutput): string[] => r.reasons.map((x) => x.code);

  it('B1: a selected spec no command expects is not-verified (spec-not-assigned)', () => {
    const w = world();
    w.doc.commands[0].expectedSpecs = ['a.spec.ts'];
    w.reseal();
    w.writeReport(0, [PASS('a.spec.ts')]);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('spec-not-assigned');
  });
  it('B1: expectedSpecs [] with an empty report is not-verified', () => {
    const w = world();
    w.doc.commands[0].expectedSpecs = [];
    w.reseal();
    w.writeReport(0, []);
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('spec-not-assigned');
  });
  it('B1: editing a command argv, cwd, expectedSpecs or confirmable keeps no valid id', () => {
    for (const edit of [
      (d: any) => d.commands[0].argv.push('--bail'),
      (d: any) => (d.commands[0].cwd = '/elsewhere'),
      (d: any) => (d.commands[0].project = 'other'),
      (d: any) => (d.completeness.status = 'partial'),
    ]) {
      const w = world();
      w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
      edit(w.doc);
      expect(codes(w.confirm())).toContain('selection-id-mismatch');
    }
  });
  it('B3: a report startTime of Infinity, the far future, or beyond the tolerance is refused', () => {
    for (const start of [Infinity, Date.UTC(2096, 0, 1), Date.now() + 10 * 60_000]) {
      const w = world();
      w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], start);
      if (start === Infinity) writeFileSync(w.report(0), require('node:fs').readFileSync(w.report(0), 'utf8').replace(/"startTime":null/g, '"startTime":1e999'));
      const r = w.confirm();
      expect({ start, verdict: r.verdict, codes: codes(r) }).toMatchObject({ verdict: 'not-verified' });
      expect(codes(r)).toContain('report-start-invalid');
    }
  });
  it('B3: a startTime later than the report file was written (clock skew beyond tolerance) is refused; within it is accepted', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], w.now + 90_000);
    const old = new Date(w.now - 3_600_000);
    utimesSync(w.report(0), old, old);
    expect(codes(w.confirm({ now: w.now + 200_000 }))).toContain('report-start-invalid');
    const fresh = new Date();
    utimesSync(w.report(0), fresh, fresh);
    expect(w.confirm().verdict).toBe('pass');
  });
  it('an attempt id that is not a plain name, or a relative workspaceRoot, is refused at parse', () => {
    const w = world();
    w.doc.attempt.id = '../../../../../old-run';
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('selection-unparseable');
    const v = world();
    v.doc.selection.workspaceRoot = 'relative/root';
    expect(codes(v.confirm())).toContain('selection-unparseable');
    const x = world();
    x.doc.selection.id = 'not-hex';
    expect(codes(x.confirm())).toContain('selection-unparseable');
  });
  it('an assigned report that is a symlink (to a sibling attempt report) is refused', () => {
    const w = world();
    const other = world({ attemptId: 'att-other' });
    other.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    // Same root needed for the file names: write the sibling report with this world's root.
    writeFileSync(nodePath.join(w.root, 'sibling.json'), reportJson([PASS(nodePath.join(w.root, 'a.spec.ts')), PASS(nodePath.join(w.root, 'b.spec.ts'))], w.now + 5000));
    require('node:fs').symlinkSync(nodePath.join(w.root, 'sibling.json'), w.report(0));
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('report-not-regular-file');
  });
  it('a report that is not a regular file (a directory) is refused without reading it', () => {
    const w = world();
    mkdirSync(w.report(0));
    expect(codes(w.confirm())).toContain('report-not-regular-file');
  });
  it('an oversized or non-regular selection file is unreadable', () => {
    const w = world();
    expect(readCappedRegularFile(w.root, 10)).toBeUndefined();
    writeFileSync(nodePath.join(w.root, 'big.json'), 'x'.repeat(100));
    expect(readCappedRegularFile(nodePath.join(w.root, 'big.json'), 10)).toBeUndefined();
    expect(readCappedRegularFile(nodePath.join(w.root, 'big.json'), 1000)).toHaveLength(100);
  });
  it('many duplicate entries for one spec stay linear', () => {
    const w = world();
    const dups = Array.from({ length: 20000 }, () => PASS('a.spec.ts'));
    w.writeReport(0, [...dups, PASS('b.spec.ts')]);
    const t = Date.now();
    expect(w.confirm().verdict).toBe('pass');
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
