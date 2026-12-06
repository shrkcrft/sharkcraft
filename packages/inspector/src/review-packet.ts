import { ChangedScopeMode } from './boundaries-changed-only.ts';
import { runBoundaryCheck } from './run-boundary-check.ts';
import { matchAffectedConventions } from '@shrkcrft/paths';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';
import { resolveVerificationCommandSet } from './resolve-verification-commands.ts';
import { rankAll } from './task-ranker.ts';
import { getChangedFiles } from './git-helpers.ts';

export interface IReviewPacket {
  changedFiles: readonly string[];
  /** Affected path-convention ids (best-effort substring match). */
  affectedPaths: readonly string[];
  /** Rules likely relevant to these changes. */
  relevantRules: readonly { id: string; title: string; reason: string }[];
  /** Pipelines/templates likely relevant. */
  relevantTemplates: readonly { id: string; name: string }[];
  relevantPipelines: readonly { id: string; title: string }[];
  /** Boundary violations restricted to the changed files. */
  boundaryViolations: readonly {
    ruleId: string;
    file: string;
    importSpecifier: string;
    line: number;
    severity: string;
    message: string;
  }[];
  /** Why `boundaryViolations` is not the full answer for the changed files (THE boundary verdict's shortfalls). */
  boundaryShortfalls?: readonly string[];
  /** Heuristic: missing tests for any changed `src/**` files. */
  missingTestsHeuristic: readonly string[];
  /** Verification commands recommended for the change set. */
  verificationCommands: readonly string[];
  /** Gates this repository has no command for, and why. */
  verificationNothingToRun?: readonly string[];
  /** Free-form instructions block intended for an AI PR reviewer. */
  reviewerInstructions: string;
}

export interface IBuildReviewPacketOptions {
  /**
   * Mode of selecting changed files:
   *  - { since: 'HEAD' } → git diff --name-only HEAD
   *  - { staged: true } → git diff --name-only --cached
   *  - { files: [...] } → explicit list (paths relative to project root)
   */
  since?: string;
  staged?: boolean;
  files?: readonly string[];
  /**
   * Working-tree default only: when undefined/true, non-ignored untracked
   * files are included — so a just-generated, never-staged source file is
   * visible to the review (and to the missing-test heuristic). Set false to
   * restore the legacy tracked-only `git diff` view. Ignored when
   * `since`/`staged`/`files` is set.
   */
  untracked?: boolean;
}

function gitDiffFiles(cwd: string, opts: IBuildReviewPacketOptions): string[] {
  if (opts.files && opts.files.length > 0) return [...opts.files];
  if (opts.staged) return getChangedFiles(cwd, { staged: true });
  if (opts.since) return getChangedFiles(cwd, { since: opts.since });
  // Default working-tree view: include non-ignored untracked files so a
  // just-generated, never-staged source file is visible to review (and to the
  // "is each new src/ file tested?" heuristic below). Mirrors `shrk changes
  // summary` and every other working-tree caller; `.gitignore` stays honored.
  // `{ untracked: false }` restores the legacy tracked-only `git diff` view.
  if (opts.untracked === false) return getChangedFiles(cwd, {});
  return getChangedFiles(cwd, { includeWorktree: true });
}

function buildPseudoTask(files: readonly string[]): string {
  // Use the top-level dir of each file as a pseudo-task description so the
  // ranker can latch onto path-aware tokens (e.g. "src services").
  const tokens = new Set<string>();
  for (const f of files) {
    for (const seg of f.split('/').slice(0, 4)) tokens.add(seg);
  }
  return [...tokens].join(' ');
}

function missingTestsHeuristic(files: readonly string[]): string[] {
  const out: string[] = [];
  const set = new Set(files);
  for (const f of files) {
    if (!f.endsWith('.ts') && !f.endsWith('.tsx')) continue;
    if (f.includes('/tests/') || f.endsWith('.spec.ts') || f.endsWith('.test.ts')) continue;
    if (!f.startsWith('src/')) continue;
    const candidate = f
      .replace(/^src\//, 'tests/')
      .replace(/\.tsx?$/, '.spec.ts');
    if (!set.has(candidate)) out.push(`${f} → expected ${candidate}`);
  }
  return out;
}

export function buildReviewPacket(
  inspection: ISharkcraftInspection,
  options: IBuildReviewPacketOptions = {},
): IReviewPacket {
  const changedFiles = gitDiffFiles(inspection.projectRoot, options);
  const pseudoTask = buildPseudoTask(changedFiles);
  const ranking = rankAll(inspection, pseudoTask, 8);

  // Affected paths: conventions the changed files structurally fall under
  // (directory-prefix match against each convention's metadata.path), not a
  // free-text substring of the description.
  const affectedPaths = matchAffectedConventions(inspection.pathService.list(), changedFiles).map(
    (p) => p.id,
  );

  // Boundary violations restricted to changed files — through THE boundary
  // orchestrator in changed-scope mode, the call `check boundaries
  // --changed-only` makes (round 11 review R11-GAP-3): a governed changed file
  // it could not read is named in `boundaryShortfalls`, never a silent 0.
  let boundaryViolations: IReviewPacket['boundaryViolations'] = [];
  let boundaryShortfalls: readonly string[] = [];
  if (inspection.boundaryRegistry.size() > 0 && changedFiles.length > 0) {
    const evalResult = runBoundaryCheck(inspection, {
      changed: { mode: ChangedScopeMode.Files, files: changedFiles },
    });
    if (evalResult.verdict === 'not-verified' && evalResult.selectedRuleIds.length > 0) {
      boundaryShortfalls = evalResult.shortfalls;
    }
    const changedSet = new Set(changedFiles);
    boundaryViolations = evalResult.violations
      .filter((v) => changedSet.has(v.file))
      .map((v) => ({
        ruleId: v.ruleId,
        file: v.file,
        importSpecifier: v.importSpecifier,
        line: v.line,
        severity: v.severity,
        message: v.message,
      }));
  }

  // Verification: prefer the project's configured verificationCommands (resolved
  // from config + matched pipelines); fall back to the generic tsc/test pair only
  // when nothing is configured. SharkCraft's own meta-checks stay as a prefix.
  const resolvedSet = resolveVerificationCommandSet(inspection, {
    pipelineIds: ranking.pipelines.slice(0, 3).map((p) => p.item.id),
    knowledgeDefaults: ['<gate:typecheck>', '<gate:test>'],
  });
  const verificationCommands = unique(['shrk doctor', 'shrk check boundaries', ...resolvedSet.commands]);

  const reviewerInstructions = [
    `# AI reviewer instructions`,
    ``,
    `This PR touches ${changedFiles.length} file(s).`,
    `Use the SharkCraft data below to focus your review:`,
    ``,
    `1. Confirm the changed files respect the project's path conventions.`,
    `2. Cross-check the listed rules — anything missing?`,
    `3. Look at the boundary violations (if any) — those are objective.`,
    `4. Look at the missing-tests heuristic — is each new src/ file tested?`,
    `5. Run the verification commands before approving.`,
    ``,
    `**Do not write code yourself.** Suggest changes to the human author; the`,
    `human uses \`shrk apply\` for any writes.`,
  ].join('\n');

  return {
    changedFiles,
    affectedPaths,
    relevantRules: ranking.rules.slice(0, 6).map((r) => ({
      id: r.item.id,
      title: r.item.title,
      reason: r.reasons.join('; '),
    })),
    relevantTemplates: ranking.templates.slice(0, 6).map((t) => ({
      id: t.item.id,
      name: t.item.name,
    })),
    relevantPipelines: ranking.pipelines.slice(0, 3).map((p) => ({
      id: p.item.id,
      title: p.item.title,
    })),
    boundaryViolations,
    ...(boundaryShortfalls.length > 0 ? { boundaryShortfalls } : {}),
    missingTestsHeuristic: missingTestsHeuristic(changedFiles),
    verificationCommands,
    ...(resolvedSet.nothingToRun.length > 0 ? { verificationNothingToRun: resolvedSet.nothingToRun } : {}),
    reviewerInstructions,
  };
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
