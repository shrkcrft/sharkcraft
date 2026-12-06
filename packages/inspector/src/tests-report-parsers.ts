/**
 * Test-report parsers for `shrk tests confirm`: Vitest JSON (the reporter of
 * Vitest 4.x, `--reporter=json`) and Jest JSON (`--json`). One parser per
 * format and a detector that refuses anything else. Pure: no filesystem.
 *
 * Both formats share one outline (the Jest result shape); they differ in
 * markers: Jest adds `wasInterrupted` and `numRuntimeErrorTestSuites`, Vitest
 * adds a `snapshot` object and no Jest-only key. A document with neither
 * family's markers is refused.
 */

export enum ETestReportFormat {
  VitestJson = 'vitest-json',
  JestJson = 'jest-json',
}

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo' | 'disabled';

export interface IParsedTestFile {
  /** The name exactly as the report wrote it (absolute for both runners). */
  readonly name: string;
  /** The file's own status: `failed` for a suite error even with no tests. */
  readonly status: 'passed' | 'failed';
  readonly tests: readonly TestStatus[];
}

export interface IParsedTestReport {
  readonly format: ETestReportFormat;
  /** Epoch milliseconds the run started. */
  readonly startTime: number;
  readonly files: readonly IParsedTestFile[];
}

export type ParseTestReportResult =
  | { readonly ok: true; readonly report: IParsedTestReport }
  | { readonly ok: false; readonly code: 'report-unparseable' | 'report-format-unsupported' | 'report-counters-inconsistent' | 'report-incomplete'; readonly detail: string };

const TEST_STATUSES: ReadonlySet<string> = new Set(['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled', 'focused']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Which of the two supported formats a parsed JSON document is, or undefined. */
export function detectTestReportFormat(doc: unknown): ETestReportFormat | undefined {
  if (!isRecord(doc)) return undefined;
  if (!Array.isArray(doc['testResults']) || typeof doc['numTotalTests'] !== 'number') return undefined;
  if (typeof doc['startTime'] !== 'number') return undefined;
  if ('wasInterrupted' in doc || 'numRuntimeErrorTestSuites' in doc) return ETestReportFormat.JestJson;
  if (isRecord(doc['snapshot'])) return ETestReportFormat.VitestJson;
  return undefined;
}

interface ICounters {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly todo: number | undefined;
}

function readFiles(doc: Record<string, unknown>): { files: IParsedTestFile[] } | { error: string } {
  const files: IParsedTestFile[] = [];
  for (const [i, raw] of (doc['testResults'] as unknown[]).entries()) {
    if (!isRecord(raw)) return { error: `testResults[${i}] is not an object` };
    const name = raw['name'];
    if (typeof name !== 'string' || name.length === 0) return { error: `testResults[${i}] has no file name` };
    const status = raw['status'];
    if (status !== 'passed' && status !== 'failed') return { error: `testResults[${i}] has status ${JSON.stringify(status)}` };
    const assertions = raw['assertionResults'];
    if (!Array.isArray(assertions)) return { error: `testResults[${i}] has no assertionResults` };
    const tests: TestStatus[] = [];
    for (const [j, a] of assertions.entries()) {
      const s = isRecord(a) ? a['status'] : undefined;
      if (typeof s !== 'string' || !TEST_STATUSES.has(s)) {
        return { error: `testResults[${i}].assertionResults[${j}] has status ${JSON.stringify(s)}` };
      }
      // Jest's `focused` carries no result of its own: it follows its failure messages.
      if (s === 'focused') {
        const msgs = isRecord(a) ? a['failureMessages'] : undefined;
        tests.push(Array.isArray(msgs) && msgs.length > 0 ? 'failed' : 'passed');
      } else tests.push(s as TestStatus);
    }
    files.push({ name, status, tests });
  }
  return { files };
}

function readCounters(doc: Record<string, unknown>): ICounters | { error: string } {
  const num = (k: string): number | undefined => (typeof doc[k] === 'number' ? (doc[k] as number) : undefined);
  const total = num('numTotalTests');
  const passed = num('numPassedTests');
  const failed = num('numFailedTests');
  const pending = num('numPendingTests');
  if (total === undefined || passed === undefined || failed === undefined || pending === undefined) {
    return { error: 'numTotalTests, numPassedTests, numFailedTests and numPendingTests must all be numbers' };
  }
  return { total, passed, failed, pending, todo: num('numTodoTests') };
}

/** The reporter's totals against the per-test statuses it lists. */
function counterMismatch(counters: ICounters, files: readonly IParsedTestFile[]): string | undefined {
  const all = files.flatMap((f) => f.tests);
  const count = (...s: TestStatus[]): number => all.filter((t) => s.includes(t)).length;
  if (counters.total !== all.length) return `numTotalTests ${counters.total} against ${all.length} listed tests`;
  if (counters.passed !== count('passed')) return `numPassedTests ${counters.passed} against ${count('passed')} passed`;
  if (counters.failed !== count('failed')) return `numFailedTests ${counters.failed} against ${count('failed')} failed`;
  const pending = counters.todo === undefined ? count('skipped', 'pending', 'disabled', 'todo') : count('skipped', 'pending', 'disabled');
  if (counters.pending !== pending) return `numPendingTests ${counters.pending} against ${pending} skipped or pending`;
  if (counters.todo !== undefined && counters.todo !== count('todo')) {
    return `numTodoTests ${counters.todo} against ${count('todo')} todo`;
  }
  return undefined;
}

function parseCommon(doc: Record<string, unknown>, format: ETestReportFormat): ParseTestReportResult {
  const counters = readCounters(doc);
  if ('error' in counters) return { ok: false, code: 'report-unparseable', detail: counters.error };
  const read = readFiles(doc);
  if ('error' in read) return { ok: false, code: 'report-unparseable', detail: read.error };
  const mismatch = counterMismatch(counters, read.files);
  if (mismatch) return { ok: false, code: 'report-counters-inconsistent', detail: mismatch };
  // A Vitest `pending` test was still queued or running when the reporter wrote the file.
  if (format === ETestReportFormat.VitestJson && read.files.some((f) => f.tests.includes('pending'))) {
    return { ok: false, code: 'report-incomplete', detail: 'a test was still pending (queued or running) when the report was written' };
  }
  return { ok: true, report: { format, startTime: doc['startTime'] as number, files: read.files } };
}

/** The Vitest 4.x JSON reporter's document. */
export function parseVitestJson(doc: unknown): ParseTestReportResult {
  if (detectTestReportFormat(doc) !== ETestReportFormat.VitestJson) {
    return { ok: false, code: 'report-format-unsupported', detail: 'not a Vitest JSON report' };
  }
  return parseCommon(doc as Record<string, unknown>, ETestReportFormat.VitestJson);
}

/** Jest's `--json` document. */
export function parseJestJson(doc: unknown): ParseTestReportResult {
  if (detectTestReportFormat(doc) !== ETestReportFormat.JestJson) {
    return { ok: false, code: 'report-format-unsupported', detail: 'not a Jest JSON report' };
  }
  return parseCommon(doc as Record<string, unknown>, ETestReportFormat.JestJson);
}

/** Parse report text: JSON, then the one parser of the detected format; anything else is refused. */
export function parseTestReportText(text: string): ParseTestReportResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { ok: false, code: 'report-unparseable', detail: `not JSON: ${(err as Error).message}` };
  }
  const format = detectTestReportFormat(doc);
  if (format === ETestReportFormat.VitestJson) return parseVitestJson(doc);
  if (format === ETestReportFormat.JestJson) return parseJestJson(doc);
  return {
    ok: false,
    code: 'report-format-unsupported',
    detail: 'neither Vitest JSON (--reporter=json) nor Jest JSON (--json)',
  };
}
