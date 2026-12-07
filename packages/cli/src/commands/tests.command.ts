import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  formatUntrustedTestCommandsDiagnostic,
  getChangedFiles,
  inspectSharkcraft,
  printableTestImpactText,
  readFeatureBundle,
  renderTestImpactText,
  suggestTestPathFor,
  type ITestImpact,
} from '@shrkcrft/inspector';
import {
  emptySelectionExit,
  flagBool,
  flagString,
  flagList,
  requireInputSelector,
  resolveCwd,
  type ICommandHandler,
  type ParsedArgs,
} from '../command-registry.ts';
import { createAttemptDirectory } from './create-attempt-directory.ts';
import { runTestImpact } from '../graph/run-test-impact.ts';
import { asJson } from '../output/format-output.ts';

function collectFiles(cwd: string, args: ParsedArgs): string[] {
  const files = flagList(args, 'files');
  const planFile = flagString(args, 'plan');
  const bundleId = flagString(args, 'bundle');
  const since = flagString(args, 'since');
  const staged = flagBool(args, 'staged');
  const out: string[] = [...files];
  // `--since <ref>` / `--staged`: collect changed files straight from git so
  // the agent's reflex `shrk tests impact --since main` works the same way as
  // `shrk impact --since` (was --files-only, forcing a manual diff).
  if (since) for (const f of getChangedFiles(cwd, { since })) out.push(f);
  if (staged) for (const f of getChangedFiles(cwd, { staged: true })) out.push(f);
  if (planFile) {
    const path = nodePath.isAbsolute(planFile) ? planFile : nodePath.join(cwd, planFile);
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
          changes?: readonly { relativePath?: string }[];
          plan?: { changes?: readonly { relativePath?: string }[] };
        };
        const changes = parsed.changes ?? parsed.plan?.changes ?? [];
        for (const c of changes) if (c.relativePath) out.push(c.relativePath);
      } catch {
        /* ignore */
      }
    }
  }
  if (bundleId) {
    const b = readFeatureBundle(cwd, bundleId);
    if (b) {
      for (const f of b.affectedFiles) out.push(f);
      for (const p of b.plans) for (const t of p.expectedTargets) out.push(t);
    }
  }
  return [...new Set(out)];
}

/** The input selectors `tests impact` / `tests missing` accept — at least one is required. */
const TEST_SELECTORS: readonly string[] = ['files', 'since', 'staged', 'plan', 'bundle'];
const TESTS_IMPACT_USAGE =
  'shrk tests impact [--files a,b] [--since <ref>] [--staged] [--plan <plan>] [--bundle <id>] [--limit <n>] [--out <file>] [--no-refresh]';
const TESTS_MISSING_USAGE =
  'shrk tests missing --files a,b | --since <ref> | --staged | --plan <plan> | --bundle <id> [--no-refresh]';

export const testsImpactCommand: ICommandHandler = {
  name: 'impact',
  description: 'Test impact analysis for changed files / plan / bundle.',
  usage: TESTS_IMPACT_USAGE,
  booleanFlags: new Set(['json', 'staged', 'no-refresh']),
  async run(args: ParsedArgs): Promise<number> {
    const noSelector = requireInputSelector(args, {
      flags: TEST_SELECTORS,
      usage: TESTS_IMPACT_USAGE,
    });
    if (noSelector !== null) return noSelector;
    const cwd = resolveCwd(args);
    const outFlag = flagString(args, 'out');
    const outPath = outFlag !== undefined && outFlag.length > 0 ? nodePath.resolve(cwd, outFlag) : undefined;
    // `--out` without a value (last token, before another flag, or `--out=`) is an error, never a dropped flag.
    if (args.flags.has('out') && outPath === undefined) {
      process.stderr.write(`--out needs a file path\nUsage: ${TESTS_IMPACT_USAGE}\n`);
      return 3;
    }
    if (outPath !== undefined && existsSync(outPath) && statSync(outPath).isDirectory()) {
      process.stderr.write(`--out ${outPath} is a directory; give a file path\n`);
      return 3;
    }
    const inspection = await inspectSharkcraft({ cwd });
    const files = collectFiles(cwd, args);
    if (files.length === 0) return emptySelectionExit(flagBool(args, 'json'));
    const result = runTestImpact(args, cwd, inspection, files, { verb: 'tests impact', selection: true });
    // The commands write into the attempt directory, so it exists once they are printed. It is the only
    // thing created: no attempt.json, because `tests confirm` reads the attempt from the selection file.
    if (result.attempt !== undefined && (result.commands?.length ?? 0) > 0) {
      const made = createAttemptDirectory(result.selection!.workspaceRoot, result.selection!.id, result.attempt.id);
      if (!made.ok) {
        // NOT VERIFIED: nothing is printed that would send reports somewhere else.
        process.stderr.write(`${printableTestImpactText(made.reason)}\n`);
        return 2;
      }
    }
    for (const u of result.untrustedTestCommands ?? []) process.stderr.write(`plane: ${printableTestImpactText(formatUntrustedTestCommandsDiagnostic(u))}\n`);
    if (result.selectionUnavailable !== undefined) process.stderr.write(`no confirmable selection: ${printableTestImpactText(result.selectionUnavailable)}\n`);
    const limitRaw = Number(flagString(args, 'limit') ?? '');
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined;
    // `--out` writes exactly the document `--json` prints, at the path the user gave.
    // The file is opened without following a symbolic link at the leaf, and no parent directory is created.
    let written: string | undefined;
    let writeFailed = false;
    if (outPath !== undefined) {
      let fd: number | undefined;
      try {
        // O_NONBLOCK: a FIFO opens (or fails) without waiting for a reader; the type is then checked on the descriptor.
        fd = openSync(
          outPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
          0o600,
        );
        if (!fstatSync(fd).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
        writeSync(fd, asJson(result) + '\n');
        written = outPath;
      } catch (err) {
        writeFailed = true;
        const code = (err as NodeJS.ErrnoException).code;
        process.stderr.write(
          `could not write --out ${printableTestImpactText(outPath)}: ${code === 'ELOOP' ? 'the path is a symbolic link' : code === 'ENOENT' ? 'the parent directory does not exist (none is created)' : code === 'ENOTREG' || code === 'ENXIO' ? 'the path is not a regular file' : (err as Error).message}\n`,
        );
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    if (flagBool(args, 'json')) {
      process.stdout.write(asJson(result) + '\n');
    } else {
      process.stdout.write(
        renderTestImpactText(result, inspection, {
          ...(limit !== undefined ? { limit } : {}),
          ...(written !== undefined ? { selectionFile: written } : {}),
        }),
      );
    }
    // A result that is not verified ran and proved nothing: exit 2, never 0. A failed --out write is exit 2 too.
    if (writeFailed) return 2;
    return result.verdict === 'pass' ? 0 : 2;
  },
};

export const testsSuggestCommand: ICommandHandler = {
  name: 'suggest',
  description: 'Suggest where a test for a given file should live.',
  usage: 'shrk tests suggest <file>',
  run(args: ParsedArgs): number {
    const file = args.positional[0];
    if (!file) {
      process.stderr.write('Usage: shrk tests suggest <file>\n');
      return 2;
    }
    process.stdout.write(suggestTestPathFor(file) + '\n');
    return 0;
  },
};

/** Where a spec is expected for each input that is not itself a spec and has no spec named after it. */
function missingSpecsOf(r: ITestImpact): string[] {
  const named = new Set<string>();
  for (const s of r.specs) for (const x of s.reasons) if (x.kind === 'sibling' && x.via) named.add(x.via);
  const changedSpecs = new Set(r.specs.filter((s) => s.reasons.some((x) => x.kind === 'changed')).map((s) => s.path));
  return r.inputs
    .filter((i) => i.state !== 'deleted' && !changedSpecs.has(i.path) && !named.has(i.path))
    .map((i) => suggestTestPathFor(i.path))
    .sort();
}

export const testsMissingCommand: ICommandHandler = {
  name: 'missing',
  description: 'Show missing test files for the given inputs.',
  usage: TESTS_MISSING_USAGE,
  booleanFlags: new Set(['json', 'staged', 'no-refresh']),
  async run(args: ParsedArgs): Promise<number> {
    // The selector is REQUIRED: without one this printed zero bytes and exit 0
    // — "you gave me nothing" rendered as "I found nothing".
    const noSelector = requireInputSelector(args, { flags: TEST_SELECTORS, usage: TESTS_MISSING_USAGE });
    if (noSelector !== null) return noSelector;
    const cwd = resolveCwd(args);
    const inspection = await inspectSharkcraft({ cwd });
    const files = collectFiles(cwd, args);
    if (files.length === 0) return emptySelectionExit(flagBool(args, 'json'));
    const r = runTestImpact(args, cwd, inspection, files, { verb: 'tests missing' });
    const missing = missingSpecsOf(r);
    if (flagBool(args, 'json')) {
      process.stdout.write(asJson({ missing, verdict: r.verdict, completeness: r.completeness }) + '\n');
      return r.verdict === 'pass' ? 0 : 2;
    }
    if (missing.length === 0) {
      // Never zero bytes on a verified run.
      process.stdout.write(`No missing tests for ${files.length} file(s).\n`);
    }
    for (const f of missing) process.stdout.write(f + '\n');
    if (r.verdict !== 'pass') process.stdout.write(`NOT VERIFIED: ${r.completeness.reasons.map((c) => c.code).join(', ') || 'incomplete analysis'}.\n`);
    return r.verdict === 'pass' ? 0 : 2;
  },
};
