/**
 * `tests confirm` engine tests over synthetic selections, attempts and reports
 * (alpha.33 WP5b). Plan V5.1–V5.5, V15.1–V15.16 (V15.5 = not-verified,
 * `report-missing`) and the section 21.4 cases.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
    numPendingTests: count('skipped', 'pending', 'disabled'),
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
  confirm(extra?: { attemptId?: string; reportPaths?: string[]; now?: number; workspaceRootError?: string; workspaceRoot?: string }): ITestsConfirmOutput;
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
function world(opts: { split?: boolean; attemptId?: string; specs?: string[]; root?: string } = {}): IWorld {
  const base = process.env['TMPDIR'] ?? tmpdir();
  if (opts.root) mkdirSync(opts.root, { recursive: true });
  const root = opts.root ? realpathSync(opts.root) : realpathSync(mkdtempSync(nodePath.join(base, 'shrk-confirm-')));
  roots.push(root);
  const specs = opts.specs ?? ['a.spec.ts', 'b.spec.ts'];
  for (const s of specs) {
    mkdirSync(nodePath.dirname(nodePath.join(root, s)), { recursive: true });
    writeFileSync(nodePath.join(root, s), `test ${s}`);
  }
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

const codes = (r: ITestsConfirmOutput): string[] => r.reasons.map((x) => x.code);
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
    const doc = JSON.parse(reportJson([{ name: '/x/a.spec.ts', tests: ['passed', 'skipped', 'todo', 'disabled'] }], 1));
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
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'b.spec.ts', tests: ['skipped', 'todo', 'disabled'] }]);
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
    expect(rel.startsWith('/')).toBe(false);
    expect(w.confirm({ reportPaths: [rel] }).verdict).toBe('pass');
    expect(w.confirm({ reportPaths: [`${w.root}/./${nodePath.relative(w.root, w.report(0))}`] }).verdict).toBe('pass');
  });
  it('V15.14 a partial selection fully executed: execution and outcome pass, the verdict is not-verified through the selection', () => {
    const w = world();
    w.doc.verdict = 'not-verified';
    w.reseal();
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
  it('two attempts of ONE selection never share a path and are judged separately', () => {
    const a = world({ attemptId: 'att-A' });
    const d = a.doc;
    const dirB = attemptDirectory(a.root, d.selection.id, 'att-B');
    mkdirSync(dirB, { recursive: true });
    const docB = JSON.parse(JSON.stringify(d));
    docB.attempt = { id: 'att-B', createdAt: d.attempt.createdAt, dir: dirB };
    for (const c of docB.commands) {
      const nr = attemptReportPath(dirB, c.index);
      c.argv = c.argv.map((x: string) => x.split(c.report).join(nr));
      c.report = nr;
    }
    expect(docB.selection.id).toBe(d.selection.id);
    expect(docB.commands[0].report).not.toBe(d.commands[0].report);
    a.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const run = (doc: unknown, extra = {}): ITestsConfirmOutput =>
      confirmTests({ selectionText: JSON.stringify(doc), sha1OfFile, workspaceRoot: a.root, ...extra });
    expect(run(d).verdict).toBe('pass');
    // Attempt B has no report of its own: it must not read attempt A's.
    const rb = run(docB);
    expect(rb.verdict).toBe('not-verified');
    expect(codes(rb)).toContain('report-missing');
    // Asking for one attempt with the other's id is refused.
    expect(codes(run(d, { attemptId: 'att-B' }))).toContain('attempt-mismatch');
    expect(run(d, { attemptId: 'att-A' }).verdict).toBe('pass');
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

describe('tests confirm: review fixes', () => {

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
  it('B3: a startTime beyond the clock is refused even when the report file is stamped as late', () => {
    const w = world();
    const start = w.now + 10 * 60_000;
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], start);
    const t = new Date(start);
    utimesSync(w.report(0), t, t);
    expect(codes(w.confirm())).toContain('report-start-invalid');
    expect(codes(w.confirm({ now: start }))).not.toContain('report-start-invalid');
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

describe('tests confirm: determinism across independently built worlds', () => {
  it('two worlds of equal content give byte-identical JSON once report times are removed', () => {
    const base = process.env['TMPDIR'] ?? tmpdir();
    const fixed = nodePath.join(realpathSync(mkdtempSync(nodePath.join(base, 'shrk-det-'))), 'ws');
    roots.push(nodePath.dirname(fixed));
    const out = (): string => {
      const w = world({ root: fixed, attemptId: 'att-fixed' });
      w.writeReport(0, [PASS('b.spec.ts'), { name: 'a.spec.ts', tests: ['passed', 'failed'] }, PASS('x.spec.ts')]);
      writeFileSync(w.specAbs('x.spec.ts'), 'x');
      const r = JSON.stringify(w.confirm(), (k, v) => (k === 'startTime' ? undefined : v));
      rmSync(fixed, { recursive: true, force: true });
      return r;
    };
    const first = out();
    const second = out();
    expect(first).toBe(second);
    expect(first).toContain('"verdict":"fail"');
  });
});

describe('tests confirm: coordinator round (rules each pinned by a failing test)', () => {
  it('duplicate command indexes and a confirmable command with no expected spec are not-verified', () => {
    const w = world({ split: true });
    w.doc.commands[1].index = 0;
    w.reseal();
    expect(codes(w.confirm())).toContain('duplicate-command-index');
    const e = world();
    e.doc.commands[0].expectedSpecs = [];
    e.reseal();
    expect(codes(e.confirm())).toContain('command-no-expected-specs');
  });
  it('attempt-paths-inconsistent: the attempt dir, and a command report', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    w.doc.attempt.dir = nodePath.join(w.root, 'elsewhere') + '/';
    expect(codes(w.confirm())).toContain('attempt-paths-inconsistent');
    const v = world();
    v.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    v.doc.commands[0].report = nodePath.join(v.root, 'other-report.json');
    expect(codes(v.confirm())).toContain('attempt-paths-inconsistent');
  });
  it('expected-spec-not-selected and no-commands', () => {
    const w = world();
    w.doc.commands[0].expectedSpecs = ['a.spec.ts', 'b.spec.ts', 'ghost.spec.ts'];
    w.reseal();
    expect(codes(w.confirm())).toContain('expected-spec-not-selected');
    const n = world();
    n.doc.commands = [];
    n.reseal();
    expect(codes(n.confirm())).toContain('no-commands');
  });
  it('the --report subset rule: a command whose report is not named is report-missing', () => {
    const w = world({ split: true });
    w.writeReport(0, [PASS('a.spec.ts')]);
    w.writeReport(1, [PASS('b.spec.ts')]);
    expect(w.confirm({ reportPaths: [w.report(0), w.report(1)] }).verdict).toBe('pass');
    const r = w.confirm({ reportPaths: [w.report(0)] });
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.find((x) => x.code === 'report-missing')?.command).toBe(1);
  });
  it('the first non-pass result decides: an unsatisfied selection beats an execution fail', () => {
    const w = world();
    w.doc.verdict = 'not-verified';
    w.reseal();
    w.writeReport(0, [PASS('a.spec.ts')]); // b.spec.ts missing: execution fails too
    const r = w.confirm();
    expect(r.selection.result).toBe('not-verified');
    expect(r.execution.result).toBe('fail');
    expect(r.verdict).toBe('not-verified');
    // And execution fail beats an outcome fail only by order: both fail, verdict fail.
    const x = world();
    x.writeReport(0, [{ name: 'a.spec.ts', tests: ['failed'] }]);
    expect(x.confirm().verdict).toBe('fail');
  });
  it('the dependency digest is checked against the EARLIEST report start', () => {
    const w = world({ split: true });
    w.writeReport(0, [PASS('a.spec.ts')], w.now + 5000);
    w.writeReport(1, [PASS('b.spec.ts')], w.now + 50_000);
    // Touched after command 0 started but before command 1 started, bytes unchanged.
    const t = new Date(w.now + 20_000);
    utimesSync(nodePath.join(w.root, 'dep.ts'), t, t);
    expect(codes(w.confirm())).toContain('sources-changed');
  });
  it('a changed lockfile (a configuration input in the digest) is not-verified', () => {
    const w = world();
    writeFileSync(nodePath.join(w.root, 'lock.yaml'), 'lock: 1');
    w.doc.selection.dependencyDigest.files.push({ path: 'lock.yaml', sha1: sha1('lock: 1') });
    w.reseal();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    expect(w.confirm().verdict).toBe('pass');
    writeFileSync(nodePath.join(w.root, 'lock.yaml'), 'lock: 2');
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(r.reasons.find((x) => x.code === 'sources-changed')?.path).toBe('lock.yaml');
  });
  it('repeated identical failures are one entry', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), { name: 'b.spec.ts', tests: ['failed'] }, { name: 'b.spec.ts', tests: ['failed'] }, { name: 'b.spec.ts', tests: ['failed'] }]);
    const r = w.confirm();
    expect(r.outcome.failed).toHaveLength(1);
    expect(r.reasons.filter((x) => x.code === 'test-failed')).toHaveLength(1);
  });
  it('real paths: a report named through an actual symlinked directory is accepted; a relative path is resolved by the engine', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const link = `${w.root}-link`;
    symlinkSync(w.root, link);
    try {
      const viaLink = nodePath.join(link, nodePath.relative(w.root, w.report(0)));
      expect(viaLink).not.toBe(w.report(0));
      expect(w.confirm({ reportPaths: [viaLink] }).verdict).toBe('pass');
      // Report file names spelled through the link are inside the root too.
      w.writeReport(0, [PASS(nodePath.join(link, 'a.spec.ts')), PASS(nodePath.join(link, 'b.spec.ts'))]);
      expect(w.confirm().verdict).toBe('pass');
    } finally {
      unlinkSync(link);
    }
  });
  it('a directory named ..odd inside the root is not outside it', () => {
    const w = world({ specs: ['..odd/a.spec.ts'] });
    w.writeReport(0, [PASS('..odd/a.spec.ts')]);
    const r = w.confirm();
    expect(codes(r)).not.toContain('report-file-outside-workspace');
    expect(r.verdict).toBe('pass');
  });
});

describe('report parsers: counters, statuses and real Vitest 4.1.2 samples', () => {
  const base = (tests: TestStatus[]): any => JSON.parse(reportJson([{ name: '/x/a.spec.ts', tests }], 1));
  const verdictOf = (doc: unknown): string => {
    const r = parseTestReportText(JSON.stringify(doc));
    return r.ok ? 'ok' : r.code;
  };
  it('each counter is checked: total, passed, failed, pending, todo', () => {
    for (const key of ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests']) {
      const doc = base(['passed', 'failed', 'skipped', 'todo']);
      expect(verdictOf(doc)).toBe('ok');
      doc[key] += 1;
      expect({ key, v: verdictOf(doc) }).toEqual({ key, v: 'report-counters-inconsistent' });
    }
  });
  it('Jest disabled counts as not executed and focused follows its failure messages', () => {
    const jest = (statuses: unknown[], extra: Record<string, number> = {}): any => {
      const doc = base(['passed']);
      delete doc.snapshot;
      doc.wasInterrupted = false;
      doc.testResults[0].assertionResults = statuses.map((x) => (typeof x === 'string' ? { status: x } : x));
      Object.assign(doc, { numTotalTests: statuses.length, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 }, extra);
      return doc;
    };
    const dis = parseTestReportText(JSON.stringify(jest(['disabled'], { numPendingTests: 1 })));
    expect(dis.ok && dis.report.files[0]?.tests).toEqual(['disabled']);
    const foc = parseTestReportText(JSON.stringify(jest([{ status: 'focused', failureMessages: [] }, { status: 'focused', failureMessages: ['boom'] }], { numPassedTests: 1, numFailedTests: 1 })));
    expect(foc.ok && foc.report.files[0]?.tests).toEqual(['passed', 'failed']);
  });
  it('a Vitest report with a test still pending is refused; Jest pending is a skipped test', () => {
    const v = base(['passed', 'pending']);
    expect(verdictOf(v)).toBe('report-incomplete');
    const j = base(['passed', 'pending']);
    delete j.snapshot;
    j.wasInterrupted = false;
    expect(verdictOf(j)).toBe('ok');
  });
  it('real Vitest 4.1.2 reports parse with consistent counters, and a real all-passing report gives pass', () => {
    const dir = nodePath.join(import.meta.dir, 'fixtures');
    const read = (n: string): string => require('node:fs').readFileSync(nodePath.join(dir, n), 'utf8');
    const mixed = parseTestReportText(read('real-vitest.json').replaceAll('@@ROOT@@', '/ws'));
    expect(mixed.ok).toBe(true);
    const names = mixed.ok ? mixed.report.files.map((f) => `${f.name.split('/').pop()}:${f.status}`) : [];
    expect(names).toContain('suiteerr.spec.js:failed');
    expect(names).toContain('pass.spec.js:passed');
    expect(parseTestReportText(read('real-vitest2.json')).ok).toBe(true);
    // The real report of the passing file, judged against a consistent selection.
    const w = world({ specs: ['pass.spec.js'] });
    const doc = JSON.parse(read('real-vitest.json').replaceAll('@@ROOT@@', w.root));
    doc.testResults = doc.testResults.filter((f: { name: string }) => f.name.endsWith('/pass.spec.js'));
    doc.numTotalTests = 2;
    doc.numPassedTests = 2;
    doc.numFailedTests = 0;
    doc.numPendingTests = 0;
    doc.numTodoTests = 0;
    doc.startTime = w.now + 5000;
    writeFileSync(w.report(0), JSON.stringify(doc));
    expect(w.confirm().verdict).toBe('pass');
  });
});

describe('tests confirm: fix round 2', () => {
  it('a symlinked attempt directory (to a sibling attempt holding a valid report) is not-verified', () => {
    const w = world({ attemptId: 'att-A' });
    const dirA = w.doc.attempt.dir as string;
    const dirB = attemptDirectory(w.root, w.doc.selection.id, 'att-B');
    mkdirSync(dirB, { recursive: true });
    writeFileSync(nodePath.join(dirB, '0.json'), reportJson([PASS(nodePath.join(w.root, 'a.spec.ts')), PASS(nodePath.join(w.root, 'b.spec.ts'))], w.now + 5000));
    rmSync(dirA, { recursive: true, force: true });
    symlinkSync(nodePath.resolve(dirB), nodePath.resolve(dirA));
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('attempt-dir-not-canonical');
    expect(codes(r)).not.toContain('report-missing');
  });
  it('a symlinked .sharkcraft directory is not-verified', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const elsewhere = `${w.root}-elsewhere`;
    require('node:fs').renameSync(nodePath.join(w.root, '.sharkcraft'), elsewhere);
    symlinkSync(elsewhere, nodePath.join(w.root, '.sharkcraft'));
    try {
      const r = w.confirm();
      expect(r.verdict).toBe('not-verified');
      expect(codes(r)).toContain('attempt-dir-not-canonical');
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
  it('readCappedRegularFile refuses a symbolic link at the leaf', () => {
    const w = world();
    writeFileSync(nodePath.join(w.root, 'real.json'), '{}');
    symlinkSync(nodePath.join(w.root, 'real.json'), nodePath.join(w.root, 'link.json'));
    expect(readCappedRegularFile(nodePath.join(w.root, 'real.json'), 100)).toBe('{}');
    expect(readCappedRegularFile(nodePath.join(w.root, 'link.json'), 100)).toBeUndefined();
  });
  it('no report is read once a selection-stage defect exists', () => {
    const w = world();
    writeFileSync(w.report(0), '{"numTotalTests": SECRETTOKEN}');
    w.doc.attempt.dir = nodePath.join(w.root, 'elsewhere') + '/';
    const r = w.confirm();
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('attempt-paths-inconsistent');
    expect(codes(r)).toContain('evidence-not-read');
    expect(codes(r)).not.toContain('report-unparseable');
    expect(r.evidence.reports).toEqual([]);
    // A soft defect (the analysis verdict) still lets the reports be judged.
    const v = world();
    v.doc.verdict = 'not-verified';
    v.reseal();
    v.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    expect(v.confirm().evidence.result).toBe('pass');
  });
  it('report and selection content never appears in a reason', () => {
    const w = world();
    writeFileSync(w.report(0), '{"numTotalTests": SECRETTOKEN}');
    const r1 = w.confirm();
    expect(codes(r1)).toContain('report-unparseable');
    expect(JSON.stringify(r1)).not.toContain('SECRETTOKEN');
    const doc = JSON.parse(reportJson([PASS(nodePath.join(w.root, 'a.spec.ts'))], w.now + 5000));
    doc.testResults[0].status = 'SECRETTOKEN';
    writeFileSync(w.report(0), JSON.stringify(doc));
    expect(JSON.stringify(w.confirm())).not.toContain('SECRETTOKEN');
    const doc2 = JSON.parse(reportJson([PASS(nodePath.join(w.root, 'a.spec.ts'))], w.now + 5000));
    doc2.testResults[0].assertionResults[0].status = 'SECRETTOKEN';
    writeFileSync(w.report(0), JSON.stringify(doc2));
    expect(JSON.stringify(w.confirm())).not.toContain('SECRETTOKEN');
    writeFileSync(w.report(0), reportJson([PASS('/SECRETTOKEN/elsewhere.spec.ts'), PASS('b.spec.ts')], w.now + 5000));
    const r4 = w.confirm();
    expect(codes(r4)).toContain('report-file-outside-workspace');
    expect(JSON.stringify(r4)).not.toContain('SECRETTOKEN');
    expect(JSON.stringify(confirmTests({ selectionText: '{SECRETTOKEN', sha1OfFile }))).not.toContain('SECRETTOKEN');
  });
  it('a root-discovery failure is a selection reason, not a throw', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')]);
    const r = w.confirm({ workspaceRootError: 'no root' });
    expect(r.verdict).toBe('not-verified');
    expect(codes(r)).toContain('workspace-root-undetermined');
  });
  it('the 2-minute skew tolerance cannot hide a spec rewritten after the run', () => {
    const w = world();
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], w.now + 90_000);
    // Written after the report file, before the (skewed) startTime; bytes unchanged.
    const t = new Date(w.now + 10_000);
    utimesSync(w.specAbs('a.spec.ts'), t, t);
    expect(codes(w.confirm())).toContain('spec-changed');
  });
  describe('no report is read once an integrity defect exists (WP5c: each defect on its own)', () => {
    const planted = (w: IWorld): void => writeFileSync(w.report(0), '{"numTotalTests": SECRETTOKEN}');
    const expectNotRead = (r: ITestsConfirmOutput, defect: string): void => {
      expect(r.verdict).toBe('not-verified');
      expect(codes(r)).toContain(defect);
      expect(codes(r)).toContain('evidence-not-read');
      expect(codes(r)).not.toContain('report-unparseable');
      expect(r.evidence.reports).toEqual([]);
      expect(JSON.stringify(r)).not.toContain('SECRETTOKEN');
    };
    it('attempt-mismatch', () => {
      const w = world();
      planted(w);
      expectNotRead(w.confirm({ attemptId: 'another-attempt' }), 'attempt-mismatch');
    });
    it('workspace-mismatch', () => {
      const w = world();
      const other = world();
      planted(w);
      expectNotRead(w.confirm({ workspaceRoot: other.root }), 'workspace-mismatch');
    });
    it('selection-id-mismatch', () => {
      const w = world();
      planted(w);
      w.doc.selection.generation = 'gen-edited';
      expectNotRead(w.confirm(), 'selection-id-mismatch');
    });
    it('spec-not-assigned', () => {
      const w = world();
      writeFileSync(w.specAbs('c.spec.ts'), 'test c.spec.ts');
      w.doc.selection.specs.push({ path: 'c.spec.ts', sha1: sha1('test c.spec.ts') });
      w.reseal();
      planted(w);
      const r = w.confirm();
      expect(codes(r)).not.toContain('selection-id-mismatch');
      expectNotRead(r, 'spec-not-assigned');
    });
  });
  it('reports are still judged when a command is unconfirmable: only that command is skipped', () => {
    const w = world({ split: true });
    w.doc.commands[0].confirmable = false;
    w.doc.commands[0].unconfirmableReason = 'the runner cannot write a report';
    w.reseal();
    writeFileSync(w.report(1), '{"numTotalTests": SECRETTOKEN}');
    const bad = w.confirm();
    expect(bad.verdict).toBe('not-verified');
    expect(codes(bad)).toContain('command-unconfirmable');
    expect(codes(bad)).toContain('report-unparseable');
    expect(codes(bad)).not.toContain('evidence-not-read');
    expect(bad.evidence.reports.map((e) => e.command)).toEqual([1]);
    w.writeReport(1, [PASS('b.spec.ts')]);
    const good = w.confirm();
    expect(good.evidence.reports).toMatchObject([{ command: 1, state: 'accepted' }]);
    expect(good.verdict).toBe('not-verified');
  });
  it('the dependency digest is touched against min(startTime, report mtime): a skewed startTime cannot hide a later touch', () => {
    const w = world();
    // The report claims a start 90 s ahead, inside the skew tolerance; the file itself was written now.
    w.writeReport(0, [PASS('a.spec.ts'), PASS('b.spec.ts')], w.now + 90_000);
    const t = new Date(w.now + 10_000);
    utimesSync(nodePath.join(w.root, 'dep.ts'), t, t);
    const r = w.confirm();
    expect(r.reasons.find((x) => x.code === 'sources-changed')?.path).toBe('dep.ts');
    expect(r.verdict).toBe('not-verified');
  });
});
