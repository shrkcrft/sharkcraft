import * as nodePath from 'node:path';
import { sha1OfFile } from '@shrkcrft/graph';
import {
  confirmTests,
  inspectSharkcraft,
  readCappedRegularFile,
  TESTS_CONFIRM_MAX_SELECTION_BYTES,
  testsConfirmExitCode,
  type ITestsConfirmOutput,
} from '@shrkcrft/inspector';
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

/** Control characters (escape sequences included) never reach the terminal from report data. */
function clean(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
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
    const cwd = resolveCwd(args);
    const selectionText = readCappedRegularFile(nodePath.resolve(cwd, selectionFlag), TESTS_CONFIRM_MAX_SELECTION_BYTES);
    // The checkout this run is in: the root `tests impact` reads (the inspection's projectRoot).
    const inspection = await inspectSharkcraft({ cwd });
    const reports = flagList(args, 'report', { split: 'never' });
    const result = confirmTests({
      selectionText,
      ...(flagString(args, 'attempt') ? { attemptId: flagString(args, 'attempt') as string } : {}),
      ...(reports.length > 0 ? { reportPaths: reports.map((p) => nodePath.resolve(cwd, p)) } : {}),
      workspaceRoot: inspection.projectRoot,
      sha1OfFile,
    });
    process.stdout.write(flagBool(args, 'json') ? asJson(result) + '\n' : renderText(result));
    return testsConfirmExitCode(result.verdict);
  },
};
