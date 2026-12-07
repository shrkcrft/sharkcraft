import * as nodePath from 'node:path';
import { sha1OfFile } from '@shrkcrft/graph';
import {
  confirmTests,
  readCappedRegularFile,
  TESTS_CONFIRM_MAX_SELECTION_BYTES,
  testsConfirmExitCode,
  type ITestsConfirmOutput,
} from '@shrkcrft/inspector';
import { inspectWorkspace } from '@shrkcrft/workspace';
import {
  flagBool,
  flagList,
  flagString,
  resolveCwd,
  type ICommandHandler,
  type ParsedArgs,
} from '../command-registry.ts';
import { ExitCode } from '../exit-codes.ts';
import { asJson, header } from '../output/format-output.ts';

const USAGE = 'shrk tests confirm --selection <tests-impact.json> [--attempt <id>] [--report <file>]... [--json]';

/**
 * Control characters never reach the terminal from report data: C0 and C1 (escape
 * sequences), the line and paragraph separators, and the bidirectional
 * embedding, override and isolate controls.
 */
const TERMINAL_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
function clean(text: string): string {
  return text.replace(TERMINAL_UNSAFE, '?');
}

function renderText(r: ITestsConfirmOutput): string {
  const lines: string[] = [header('Tests confirm')];
  lines.push(`Verdict: ${r.verdict === 'not-verified' ? 'NOT VERIFIED' : r.verdict}`);
  lines.push(`  selection: ${r.selection.result}  evidence: ${r.evidence.result}  execution: ${r.execution.result}  outcome: ${r.outcome.result}`);
  for (const reason of r.reasons) {
    const where = [reason.command !== undefined ? `command ${reason.command}` : '', reason.path ?? ''].filter(Boolean).join(' ');
    lines.push(`  [${reason.stage}] ${reason.code}${where ? ` (${clean(where)})` : ''}: ${clean(reason.detail)}`);
  }
  if (r.extraSpecs.length > 0) {
    lines.push(`Extra specs (listed, not judged for completeness; a failure counts): ${r.extraSpecs.length}`);
    for (const e of r.extraSpecs) lines.push(`  ${clean(e.spec)} (command ${e.command}, ${e.status})`);
  }
  lines.push('');
  lines.push('A non-zero exit of a test command is a failure whatever this says: `tests confirm` does not observe the process exit status.');
  lines.push(r.trustBoundary);
  return lines.join('\n') + '\n';
}

export const testsConfirmCommand: ICommandHandler = {
  name: 'confirm',
  description: 'Confirm from the report files of an attempt that the selected specs ran and passed (reads files, runs nothing).',
  usage: USAGE,
  booleanFlags: new Set(['json']),
  flags: new Set(['selection', 'attempt', 'report', 'json']),
  async run(args: ParsedArgs): Promise<number> {
    const selectionFlag = flagString(args, 'selection');
    if (!selectionFlag) {
      process.stderr.write(`--selection <tests-impact.json> is required.\nUsage: ${USAGE}\n`);
      return ExitCode.UsageError;
    }
    // `--attempt` asserts which attempt is confirmed: given without a value it is an error, never a skipped check.
    if (args.flags.has('attempt') && !flagString(args, 'attempt')) {
      process.stderr.write(`--attempt needs an attempt id.\nUsage: ${USAGE}\n`);
      return ExitCode.UsageError;
    }
    const cwd = resolveCwd(args);
    const selectionText = readCappedRegularFile(nodePath.resolve(cwd, selectionFlag), TESTS_CONFIRM_MAX_SELECTION_BYTES);
    // The checkout this run is in: `inspectWorkspace({ startDir })` of `@shrkcrft/workspace`, the
    // `projectRoot` `inspectSharkcraft` reports. It looks for marker files and reads package.json and
    // the tsconfig; it executes no project code.
    let workspaceRoot: string | undefined;
    let workspaceRootError: string | undefined;
    try {
      workspaceRoot = (await inspectWorkspace({ startDir: cwd })).projectRoot;
    } catch {
      workspaceRootError = 'the checkout root could not be determined from the working directory';
    }
    const reports = flagList(args, 'report', { split: 'never' });
    const result = confirmTests({
      selectionText,
      ...(flagString(args, 'attempt') ? { attemptId: flagString(args, 'attempt') as string } : {}),
      ...(reports.length > 0 ? { reportPaths: reports.map((p) => nodePath.resolve(cwd, p)) } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(workspaceRootError !== undefined ? { workspaceRootError } : {}),
      sha1OfFile,
    });
    process.stdout.write(flagBool(args, 'json') ? asJson(result) + '\n' : renderText(result));
    return testsConfirmExitCode(result.verdict);
  },
};
