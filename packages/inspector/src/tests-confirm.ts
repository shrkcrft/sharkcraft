/**
 * `shrk tests confirm`: judge a test run from the files it left, never by
 * running anything (alpha.33, plan sections 15 and 21.4).
 *
 * Four results, settled in this order, the first that is not `pass` deciding the
 * verdict: selection, evidence, execution, outcome. Execution and outcome are
 * `not-verified` when the evidence is. The process exit status is not observed
 * (`observesProcessExit: false`): a non-zero exit is a failure whatever this
 * says. The checks show a report is consistent with its attempt; they are not
 * protection against a deliberately fabricated report.
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  attemptDirectory,
  attemptReportPath,
  computeSelectionId,
  type ITestAttempt,
  type ITestCommand,
  type ITestSelection,
  type ITestSelectionDocument,
} from './tests-selection-contract.ts';
import { type IParsedTestFile, parseTestReportText } from './tests-report-parsers.ts';

export const TESTS_CONFIRM_SCHEMA = 'sharkcraft.tests-confirm/v1';

export const TESTS_CONFIRM_TRUST_BOUNDARY =
  'The checks show that a report is consistent with its attempt: the right checkout, generation and time, and unchanged sources. They protect against accidental reuse and wrong attribution, not against a deliberately fabricated report.';

export const TESTS_CONFIRM_EXIT_RULE =
  'A non-zero exit of a test command is a failure whatever `tests confirm` says: confirmation never overrides a failed or interrupted process.';

/** Largest selection document `tests confirm` reads. */
export const TESTS_CONFIRM_MAX_SELECTION_BYTES = 16 * 1024 * 1024;
/** Largest report `tests confirm` reads. */
export const TESTS_CONFIRM_MAX_REPORT_BYTES = 128 * 1024 * 1024;
/**
 * How far a report's `startTime` may lie in the future of the clock, and of the
 * report file's own modification time. A run starts before its report is
 * written, so a start later than the file's mtime (beyond clock skew) is not a
 * run that wrote this file.
 */
export const TESTS_CONFIRM_START_TOLERANCE_MS = 2 * 60 * 1000;

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const SELECTION_ID_PATTERN = /^[0-9a-f]{64}$/;

export type TestsConfirmVerdict = 'pass' | 'fail' | 'not-verified';
export type TestsConfirmResult = 'pass' | 'fail' | 'not-verified';
export type TestsConfirmStage = 'selection' | 'evidence' | 'execution' | 'outcome';

export interface ITestsConfirmReason {
  readonly stage: TestsConfirmStage;
  readonly code: string;
  readonly detail: string;
  readonly command?: number;
  readonly path?: string;
}

export interface ITestsConfirmReportEntry {
  readonly command: number;
  /** The assigned report path (absolute). Volatile. */
  readonly path: string;
  readonly state: 'accepted' | 'rejected';
  readonly format?: string;
  /** Epoch ms the run started, from the report. Volatile. */
  readonly startTime?: number;
  readonly files?: number;
  readonly reasons: readonly string[];
}

export interface ITestsConfirmMissing {
  readonly command: number;
  readonly spec: string;
}

export interface ITestsConfirmFailure {
  readonly command: number;
  readonly spec: string;
  readonly kind: 'test-failed' | 'suite-error';
  readonly failedTests: number;
}

export interface ITestsConfirmConflict {
  readonly spec: string;
  readonly commands: readonly number[];
}

export interface ITestsConfirmExtraSpec {
  readonly command: number;
  readonly spec: string;
  readonly status: 'passed' | 'failed' | 'not-executed';
}

export interface ITestsConfirmOutput {
  readonly schema: typeof TESTS_CONFIRM_SCHEMA;
  readonly selectionId: string | null;
  readonly attemptId: string | null;
  readonly verdict: TestsConfirmVerdict;
  readonly selection: {
    readonly result: TestsConfirmResult;
    /** The selection's own analysis verdict, null when it did not parse. */
    readonly analysisVerdict: string | null;
    readonly specs: number;
    readonly commands: number;
  };
  readonly evidence: {
    readonly result: TestsConfirmResult;
    readonly reports: readonly ITestsConfirmReportEntry[];
  };
  readonly execution: {
    readonly result: TestsConfirmResult;
    readonly missing: readonly ITestsConfirmMissing[];
    readonly notExecuted: readonly ITestsConfirmMissing[];
  };
  readonly outcome: {
    readonly result: TestsConfirmResult;
    readonly failed: readonly ITestsConfirmFailure[];
    readonly conflicting: readonly ITestsConfirmConflict[];
  };
  readonly extraSpecs: readonly ITestsConfirmExtraSpec[];
  readonly observesProcessExit: false;
  readonly processExitRule: string;
  readonly trustBoundary: string;
  readonly reasons: readonly ITestsConfirmReason[];
}

export interface ITestsConfirmInput {
  /** The text of the `tests impact` JSON file; `undefined` when it could not be read. */
  readonly selectionText: string | undefined;
  /** `--attempt <id>`: must be the attempt the selection document carries. */
  readonly attemptId?: string;
  /** `--report` paths, already resolved to absolute; omitted: every assigned path is read. */
  readonly reportPaths?: readonly string[];
  /** The checkout this run is in; when given it must be the selection's workspace root (real paths). */
  readonly workspaceRoot?: string;
  /** SHA-1 of a file's content now, `undefined` when unreadable (the graph's `sha1OfFile`). */
  readonly sha1OfFile: (absPath: string) => string | undefined;
  /** Why the checkout root could not be determined; makes the selection NOT VERIFIED. */
  readonly workspaceRootError?: string;
  /** The clock in epoch ms (tests inject it). */
  readonly now?: number;
}

/**
 * Read a regular file of at most `maxBytes` as UTF-8: `undefined` for a
 * missing file, a symbolic link at the leaf, a FIFO, a device, a directory or an
 * oversized file, decided on the opened descriptor so that none of them can
 * hang or exhaust memory and the file cannot be swapped between check and read.
 */
export function readCappedRegularFile(absPath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    // One open decides everything: no link is followed at the leaf, a FIFO opens without
    // blocking and is then refused by the type check, and the size and the read both use the fd.
    fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    return readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The exit code of a verdict: 0 pass, 1 fail, 2 NOT VERIFIED (the repository's `ExitCode`). */
export function testsConfirmExitCode(verdict: TestsConfirmVerdict): 0 | 1 | 2 {
  return verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2;
}

// ── selection document ──────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

function isPathSha(v: unknown): boolean {
  return isRecord(v) && typeof v['path'] === 'string' && typeof v['sha1'] === 'string';
}

function validTime(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

/** Validate the slice of a `tests impact` document confirm reads; an error names the first defect. */
export function readSelectionDocument(raw: unknown): { doc: ITestSelectionDocument } | { error: string } {
  if (!isRecord(raw)) return { error: 'the document is not a JSON object' };
  if (typeof raw['verdict'] !== 'string') return { error: 'no `verdict`' };
  const sel = raw['selection'];
  if (!isRecord(sel)) return { error: 'no `selection`' };
  for (const k of ['id', 'workspaceRoot', 'generation'] as const) {
    if (typeof sel[k] !== 'string' || (sel[k] as string).length === 0) return { error: `selection.${k} is missing` };
  }
  if (!SELECTION_ID_PATTERN.test(sel['id'] as string)) return { error: 'selection.id is not a SHA-256 hex digest' };
  if (!nodePath.isAbsolute(sel['workspaceRoot'] as string)) return { error: 'selection.workspaceRoot is not an absolute path' };
  const completeness = raw['completeness'];
  if (completeness !== undefined && !(isRecord(completeness) && typeof completeness['status'] === 'string')) {
    return { error: 'completeness.status is not a string' };
  }
  if (!validTime(sel['createdAt'])) return { error: 'selection.createdAt is not a time' };
  if (!Array.isArray(sel['specs']) || !sel['specs'].every(isPathSha)) return { error: 'selection.specs[] needs path and sha1' };
  const digest = sel['dependencyDigest'];
  if (!isRecord(digest) || !Array.isArray(digest['files']) || !digest['files'].every(isPathSha)) {
    return { error: 'selection.dependencyDigest.files[] needs path and sha1' };
  }
  const att = raw['attempt'];
  if (!isRecord(att) || typeof att['id'] !== 'string' || att['id'].length === 0 || typeof att['dir'] !== 'string') {
    return { error: 'no `attempt` with id and dir' };
  }
  if (!ATTEMPT_ID_PATTERN.test(att['id'])) return { error: 'attempt.id is not made of letters, digits, `_` and `-`' };
  if (!validTime(att['createdAt'])) return { error: 'attempt.createdAt is not a time' };
  if (!Array.isArray(raw['commands'])) return { error: 'no `commands`' };
  for (const [i, c] of raw['commands'].entries()) {
    if (!isRecord(c)) return { error: `commands[${i}] is not an object` };
    if (!Number.isInteger(c['index'])) return { error: `commands[${i}].index is not an integer` };
    if (typeof c['report'] !== 'string' || typeof c['project'] !== 'string' || typeof c['cwd'] !== 'string') {
      return { error: `commands[${i}] needs project, cwd and report` };
    }
    if (!isStringArray(c['argv']) || !isStringArray(c['template']) || !isStringArray(c['expectedSpecs'])) {
      return { error: `commands[${i}] needs argv, template and expectedSpecs as string arrays` };
    }
    if (typeof c['confirmable'] !== 'boolean') return { error: `commands[${i}].confirmable is not a boolean` };
  }
  return { doc: raw as unknown as ITestSelectionDocument };
}

// ── paths ───────────────────────────────────────────────────────────────────

/** Real path of a file that may not exist: the real path of its nearest existing directory plus the rest. */
function realPathLoose(p: string): string {
  const abs = nodePath.resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = nodePath.dirname(abs);
    if (parent === abs) return abs;
    return nodePath.join(realPathLoose(parent), nodePath.basename(abs));
  }
}

function isInside(root: string, p: string): boolean {
  const rel = nodePath.relative(root, p);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + nodePath.sep) && !nodePath.isAbsolute(rel);
}

function toPosix(p: string): string {
  return p.split(nodePath.sep).join('/');
}

/** The later of the modification and change time, ms; `undefined` when the file cannot be stat'ed. */
function lastTouchMs(absPath: string): number | undefined {
  try {
    const st = statSync(absPath);
    return Math.max(st.mtimeMs, st.ctimeMs);
  } catch {
    return undefined;
  }
}

// ── the engine ──────────────────────────────────────────────────────────────

function compareReasons(a: ITestsConfirmReason, b: ITestsConfirmReason): number {
  const stages: TestsConfirmStage[] = ['selection', 'evidence', 'execution', 'outcome'];
  return (
    stages.indexOf(a.stage) - stages.indexOf(b.stage) ||
    cmp(a.code, b.code) ||
    (a.command ?? -1) - (b.command ?? -1) ||
    cmp(a.path ?? '', b.path ?? '') ||
    cmp(a.detail, b.detail)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface IObservation {
  readonly command: number;
  readonly spec: string;
  readonly state: 'passed' | 'failed' | 'not-run';
  readonly failedTests: number;
  readonly suiteError: boolean;
}

function observe(file: IParsedTestFile, command: number, spec: string): IObservation {
  const failedTests = file.tests.filter((t) => t === 'failed').length;
  const suiteError = file.status === 'failed' && failedTests === 0;
  const executed = file.tests.some((t) => t === 'passed' || t === 'failed');
  const state = failedTests > 0 || file.status === 'failed' ? 'failed' : executed ? 'passed' : 'not-run';
  return { command, spec, state, failedTests, suiteError };
}

export function confirmTests(input: ITestsConfirmInput): ITestsConfirmOutput {
  const reasons: ITestsConfirmReason[] = [];
  const reject = (stage: TestsConfirmStage, code: string, detail: string, extra: { command?: number; path?: string } = {}): void => {
    reasons.push({ stage, code, detail, ...extra });
  };

  // 1. Parse the selection document.
  const doc = parseSelection(input.selectionText, reject);
  if (!doc) return finish(null, reasons, null);

  const { selection, attempt, commands } = doc;
  const root = realPathLoose(selection.workspaceRoot);
  let selectionOk = true;
  // A defect of the selection's own integrity (as against its analysis verdict or an
  // unconfirmable runner): no report is read while one exists.
  let integrityOk = true;
  const selFail = (code: string, detail: string, soft = false): void => {
    selectionOk = false;
    if (!soft) integrityOk = false;
    reject('selection', code, detail);
  };
  if (input.workspaceRootError !== undefined) selFail('workspace-root-undetermined', input.workspaceRootError);

  if (doc.verdict !== 'pass') selFail('selection-verdict-not-pass', `the selection's own verdict is ${doc.verdict}`, true);
  if (selection.specs.length === 0) selFail('empty-selection', 'the selection names no spec; an empty selection never authorizes skipping verification', true);
  else if (commands.length === 0) selFail('no-commands', 'the selection has specs but no command that runs them');
  const seenIndex = new Set<number>();
  for (const c of commands) {
    if (seenIndex.has(c.index)) selFail('duplicate-command-index', `command index ${c.index} occurs twice: two commands would share one report path`);
    seenIndex.add(c.index);
    if (c.confirmable && c.expectedSpecs.length === 0) selFail('command-no-expected-specs', `command ${c.index} expects no spec, so its report could never be judged`);
    if (!c.confirmable) selFail('command-unconfirmable', `command ${c.index} (${c.project}): ${c.unconfirmableReason ?? 'its runner cannot write a Vitest or Jest JSON report'}`, true);
  }
  if (input.attemptId !== undefined && input.attemptId !== attempt.id) {
    selFail('attempt-mismatch', `--attempt ${input.attemptId} is not the selection's attempt ${attempt.id}`);
  }
  if (input.workspaceRoot !== undefined && realPathLoose(input.workspaceRoot) !== root) {
    selFail('workspace-mismatch', 'the selection was made in another checkout');
  }
  const expectedId = computeSelectionId({
    workspaceRoot: selection.workspaceRoot,
    generation: selection.generation,
    verdict: doc.verdict,
    completenessStatus: doc.completeness?.status ?? null,
    specs: selection.specs,
    dependencyFiles: selection.dependencyDigest.files,
    commands,
  });
  if (expectedId !== selection.id) selFail('selection-id-mismatch', 'the selection id does not match its own content: the document was edited or was not produced by `tests impact`');
  const attemptDir = attemptDirectory(selection.workspaceRoot, selection.id, attempt.id);
  // The directory must be the canonical one on disk: a symbolic link in any component
  // (`.sharkcraft`, `<selectionId>`, `<attemptId>`) would let another attempt's files stand in.
  const canonicalDir = nodePath.join(root, '.sharkcraft', 'reports', 'tests', selection.id, attempt.id);
  if (realPathLoose(attemptDir) !== canonicalDir) {
    selFail('attempt-dir-not-canonical', 'the attempt directory resolves through a symbolic link or outside <workspaceRoot>/.sharkcraft/reports/tests/<selectionId>/<attemptId>/');
  }
  if (nodePath.resolve(attempt.dir) !== nodePath.resolve(attemptDir)) {
    selFail('attempt-paths-inconsistent', 'the attempt directory is not <workspaceRoot>/.sharkcraft/reports/tests/<selectionId>/<attemptId>/');
  }
  const specSha = new Map(selection.specs.map((s) => [s.path, s.sha1] as const));
  for (const c of commands) {
    if (c.report !== attemptReportPath(attemptDir, c.index)) selFail('attempt-paths-inconsistent', `command ${c.index}'s report is not the path assigned to it in the attempt`);
    for (const spec of c.expectedSpecs) {
      if (!specSha.has(spec)) selFail('expected-spec-not-selected', `command ${c.index} expects ${spec}, which the selection does not list`);
    }
  }

  const assignedSpecs = new Set(commands.filter((c) => c.confirmable).flatMap((c) => c.expectedSpecs));
  for (const s of selection.specs) {
    if (!assignedSpecs.has(s.path) && !commands.some((c) => !c.confirmable && c.expectedSpecs.includes(s.path))) {
      selFail('spec-not-assigned', `${s.path} is selected but no command expects it, so nothing would ever judge it`);
    }
  }

  if (!integrityOk) {
    reject('evidence', 'evidence-not-read', 'no report was read: the selection is not well-formed');
    return finish(doc, reasons, {
      results: { selection: 'not-verified', evidence: 'not-verified', execution: 'not-verified', outcome: 'not-verified' },
      entries: [],
      missing: [],
      notExecuted: [],
      failed: [],
      conflicting: [],
      extra: [],
    });
  }

  // 2. Evidence: the assigned reports.
  const confirmable = commands.filter((c) => c.confirmable);
  const assigned = new Map(confirmable.map((c) => [realPathLoose(c.report), c] as const));
  const given = input.reportPaths === undefined ? undefined : new Set<string>();
  for (const p of input.reportPaths ?? []) {
    const real = realPathLoose(p);
    if (!assigned.has(real)) reject('evidence', 'report-not-assigned', 'not one of the attempt\'s assigned report paths', { path: p });
    else given?.add(real);
  }
  const attemptStart = Date.parse(attempt.createdAt);
  const now = input.now ?? Date.now();
  const entries: ITestsConfirmReportEntry[] = [];
  const parsed = new Map<number, IParsedTestFile[]>();
  const starts: number[] = [];
  for (const c of [...confirmable].sort((a, b) => a.index - b.index)) {
    const real = realPathLoose(c.report);
    const bad: string[] = [];
    const rejectReport = (code: string, detail: string): void => {
      bad.push(code);
      reject('evidence', code, detail, { command: c.index, path: c.report });
    };
    if (given && !given.has(real)) {
      rejectReport('report-missing', `no --report was given for command ${c.index}'s assigned path`);
      entries.push({ command: c.index, path: c.report, state: 'rejected', reasons: bad });
      continue;
    }
    let lst: ReturnType<typeof lstatSync> | undefined;
    try {
      lst = lstatSync(c.report);
    } catch {
      lst = undefined;
    }
    if (!lst) {
      rejectReport('report-missing', `the assigned report of command ${c.index} does not exist or cannot be read`);
      entries.push({ command: c.index, path: c.report, state: 'rejected', reasons: bad });
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      rejectReport('report-not-regular-file', `the assigned report of command ${c.index} is a symbolic link or not a regular file`);
    }
    const text = bad.length === 0 ? readCappedRegularFile(real, TESTS_CONFIRM_MAX_REPORT_BYTES) : undefined;
    if (text === undefined) {
      if (bad.length === 0) rejectReport('report-unreadable', `the assigned report of command ${c.index} cannot be read as a regular file of at most ${TESTS_CONFIRM_MAX_REPORT_BYTES} bytes`);
      entries.push({ command: c.index, path: c.report, state: 'rejected', reasons: bad });
      continue;
    }
    const res = parseTestReportText(text);
    if (!res.ok) {
      rejectReport(res.code, res.detail);
      entries.push({ command: c.index, path: c.report, state: 'rejected', reasons: bad });
      continue;
    }
    const rep = res.report;
    if (!Number.isFinite(rep.startTime)) {
      rejectReport('report-start-invalid', 'the report\'s startTime is not a finite number');
    } else if (rep.startTime > now + TESTS_CONFIRM_START_TOLERANCE_MS) {
      rejectReport('report-start-invalid', `the report's startTime ${new Date(rep.startTime).toISOString()} is later than the clock`);
    } else if (rep.startTime > (lst.mtimeMs) + TESTS_CONFIRM_START_TOLERANCE_MS) {
      rejectReport('report-start-invalid', 'the report\'s startTime is later than the report file was written');
    } else if (rep.startTime < attemptStart) {
      rejectReport('report-before-attempt', `the run started at ${new Date(rep.startTime).toISOString()}, before the attempt was created at ${attempt.createdAt}`);
    }
    const files: IParsedTestFile[] = [];
    for (const f of rep.files) {
      const abs = realPathLoose(nodePath.isAbsolute(f.name) ? f.name : nodePath.join(root, f.name));
      if (!isInside(root, abs)) {
        rejectReport('report-file-outside-workspace', 'the report names a file outside the workspace root');
        continue;
      }
      files.push({ ...f, name: toPosix(nodePath.relative(root, abs)) });
    }
    // The tolerance for a start later than the file's own mtime must not hide a later rewrite.
    const runStart = Math.min(rep.startTime, lst.mtimeMs);
    for (const spec of c.expectedSpecs) {
      const abs = nodePath.join(root, spec);
      const hashNow = input.sha1OfFile(abs);
      if (hashNow !== specSha.get(spec)) rejectReport('spec-changed', `${spec} differs from the selection's SHA-1 (or is unreadable)`);
      else if ((lastTouchMs(abs) ?? Infinity) > runStart) rejectReport('spec-changed', `${spec} was modified after the report's run started`);
    }
    starts.push(runStart);
    if (bad.length === 0) parsed.set(c.index, files);
    entries.push({
      command: c.index,
      path: c.report,
      state: bad.length === 0 ? 'accepted' : 'rejected',
      format: rep.format,
      startTime: rep.startTime,
      files: rep.files.length,
      reasons: [...new Set(bad)].sort(),
    });
  }
  // Dependency digest: content now against the selection, and untouched since the earliest run began.
  const earliest = starts.length > 0 ? Math.min(...starts) : undefined;
  for (const f of [...selection.dependencyDigest.files].sort((a, b) => cmp(a.path, b.path))) {
    const abs = nodePath.join(root, f.path);
    if (input.sha1OfFile(abs) !== f.sha1) {
      reject('evidence', 'sources-changed', `${f.path} changed since the selection (or is unreadable)`, { path: f.path });
    } else if (earliest !== undefined && (lastTouchMs(abs) ?? Infinity) > earliest) {
      reject('evidence', 'sources-changed', `${f.path} was modified after the run started`, { path: f.path });
    }
  }
  const evidenceOk = !reasons.some((r) => r.stage === 'evidence') && confirmable.length > 0;

  // 3. Execution and 4. outcome, only over valid evidence.
  const missing: ITestsConfirmMissing[] = [];
  const notExecuted: ITestsConfirmMissing[] = [];
  const failed: ITestsConfirmFailure[] = [];
  const conflicting: ITestsConfirmConflict[] = [];
  const extra: ITestsConfirmExtraSpec[] = [];
  if (evidenceOk) {
    const observations: IObservation[] = [];
    for (const c of confirmable) {
      const files = parsed.get(c.index) ?? [];
      const expected = new Set(c.expectedSpecs);
      const byName = new Map<string, IObservation[]>();
      for (const f of files) {
        const o = observe(f, c.index, f.name);
        observations.push(o);
        const list = byName.get(f.name);
        if (list) list.push(o);
        else byName.set(f.name, [o]);
      }
      for (const spec of c.expectedSpecs) {
        const obs = byName.get(spec);
        if (!obs) missing.push({ command: c.index, spec });
        else if (obs.every((o) => o.state === 'not-run')) notExecuted.push({ command: c.index, spec });
      }
      for (const [name, obs] of byName) {
        if (expected.has(name)) continue;
        const state = obs.some((o) => o.state === 'failed') ? 'failed' : obs.some((o) => o.state === 'passed') ? 'passed' : 'not-executed';
        extra.push({ command: c.index, spec: name, status: state });
      }
    }
    const seenFailure = new Set<string>();
    for (const o of observations) {
      if (o.state !== 'failed') continue;
      const kind = o.suiteError ? 'suite-error' : 'test-failed';
      const key = `${o.command}\0${o.spec}\0${kind}\0${o.failedTests}`;
      if (seenFailure.has(key)) continue;
      seenFailure.add(key);
      failed.push({ command: o.command, spec: o.spec, kind, failedTests: o.failedTests });
    }
    const bySpec = new Map<string, IObservation[]>();
    for (const o of observations) {
      const list = bySpec.get(o.spec);
      if (list) list.push(o);
      else bySpec.set(o.spec, [o]);
    }
    for (const [spec, obs] of bySpec) {
      if (obs.some((o) => o.state === 'failed') && obs.some((o) => o.state === 'passed')) {
        conflicting.push({ spec, commands: [...new Set(obs.map((o) => o.command))].sort((a, b) => a - b) });
      }
    }
    const order = (a: { command: number; spec: string }, b: { command: number; spec: string }): number => a.command - b.command || cmp(a.spec, b.spec);
    missing.sort(order);
    notExecuted.sort(order);
    failed.sort((a, b) => order(a, b) || cmp(a.kind, b.kind));
    extra.sort(order);
    conflicting.sort((a, b) => cmp(a.spec, b.spec));
    for (const m of missing) reject('execution', 'missing', `${m.spec} is absent from command ${m.command}'s report`, { command: m.command, path: m.spec });
    for (const m of notExecuted) reject('execution', 'not-executed', `${m.spec} has no passed or failed test in command ${m.command}'s report`, { command: m.command, path: m.spec });
    for (const f of failed) reject('outcome', f.kind === 'suite-error' ? 'suite-error' : 'test-failed', `${f.spec}: ${f.kind === 'suite-error' ? 'the suite failed without running a test' : `${f.failedTests} test(s) failed`}`, { command: f.command, path: f.spec });
    for (const c of conflicting) reject('outcome', 'conflicting-results', `${c.spec}: one report observed a failure, another a pass`, { path: c.spec });
  }

  const evidenceResult: TestsConfirmResult = evidenceOk ? 'pass' : 'not-verified';
  const result: IResults = {
    selection: selectionOk ? 'pass' : 'not-verified',
    evidence: evidenceResult,
    execution: !evidenceOk ? 'not-verified' : missing.length + notExecuted.length > 0 ? 'fail' : 'pass',
    outcome: !evidenceOk ? 'not-verified' : failed.length + conflicting.length > 0 ? 'fail' : 'pass',
  };
  return finish(doc, reasons, {
    results: result,
    entries,
    missing,
    notExecuted,
    failed,
    conflicting,
    extra,
  });
}

interface IResults {
  readonly selection: TestsConfirmResult;
  readonly evidence: TestsConfirmResult;
  readonly execution: TestsConfirmResult;
  readonly outcome: TestsConfirmResult;
}

interface IDetail {
  readonly results: IResults;
  readonly entries: readonly ITestsConfirmReportEntry[];
  readonly missing: readonly ITestsConfirmMissing[];
  readonly notExecuted: readonly ITestsConfirmMissing[];
  readonly failed: readonly ITestsConfirmFailure[];
  readonly conflicting: readonly ITestsConfirmConflict[];
  readonly extra: readonly ITestsConfirmExtraSpec[];
}

function parseSelection(
  text: string | undefined,
  reject: (stage: TestsConfirmStage, code: string, detail: string) => void,
): ITestSelectionDocument | undefined {
  if (text === undefined) {
    reject('selection', 'selection-unreadable', 'the selection file could not be read');
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    reject('selection', 'selection-unparseable', 'not JSON');
    return undefined;
  }
  const read = readSelectionDocument(raw);
  if ('error' in read) {
    reject('selection', 'selection-unparseable', read.error);
    return undefined;
  }
  return read.doc;
}

function finish(doc: ITestSelectionDocument | null, reasons: ITestsConfirmReason[], detail: IDetail | null): ITestsConfirmOutput {
  const results: IResults = detail?.results ?? {
    selection: 'not-verified',
    evidence: 'not-verified',
    execution: 'not-verified',
    outcome: 'not-verified',
  };
  const order: TestsConfirmStage[] = ['selection', 'evidence', 'execution', 'outcome'];
  const first = order.find((s) => results[s] !== 'pass');
  const verdict: TestsConfirmVerdict = first === undefined ? 'pass' : results[first];
  const selection: ITestSelection | undefined = doc?.selection;
  const attempt: ITestAttempt | undefined = doc?.attempt;
  const commands: readonly ITestCommand[] = doc?.commands ?? [];
  return {
    schema: TESTS_CONFIRM_SCHEMA,
    selectionId: selection?.id ?? null,
    attemptId: attempt?.id ?? null,
    verdict,
    selection: {
      result: results.selection,
      analysisVerdict: doc?.verdict ?? null,
      specs: selection?.specs.length ?? 0,
      commands: commands.length,
    },
    evidence: { result: results.evidence, reports: detail?.entries ?? [] },
    execution: { result: results.execution, missing: detail?.missing ?? [], notExecuted: detail?.notExecuted ?? [] },
    outcome: { result: results.outcome, failed: detail?.failed ?? [], conflicting: detail?.conflicting ?? [] },
    extraSpecs: detail?.extra ?? [],
    observesProcessExit: false,
    processExitRule: TESTS_CONFIRM_EXIT_RULE,
    trustBoundary: TESTS_CONFIRM_TRUST_BOUNDARY,
    reasons: [...reasons].sort(compareReasons),
  };
}
