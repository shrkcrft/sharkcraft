import { PipelineStepType } from '@shrkcrft/pipelines';
import { ambiguousPackageManagerReason } from './ambiguous-package-manager-reason.ts';
import { expandPackageManagerPlaceholders } from './expand-package-manager-placeholders.ts';
import type { IVerificationCommandSet } from './i-verification-command-set.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import { resolveWorkspaceGates } from './resolve-workspace-gates.ts';
import type { WorkspaceGate } from './workspace-gate.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';

/**
 * Resolve the verification commands an agent should run after a task, grounded
 * in the pack rather than a generic default. Precedence (first non-empty wins):
 *
 *   1. The matched pipeline's command-type gate steps — the gates the pipeline
 *      author actually declared for this class of work (e.g. the engine
 *      `feature-dev` pipeline's `bun x tsc … --noEmit` + `bun test`).
 *   2. The project's `sharkcraft.config.ts verificationCommands[]` — the
 *      trusted, repo-wide gate set (the same source `apply --validate` runs).
 *   3. The caller-supplied knowledge action-hint defaults — used only when
 *      neither of the above declares anything.
 *   4. The repository's own scripts for the `fallbackGates` the caller names
 *      (its `test` script, its `typecheck` script …), built by
 *      `buildWorkspaceCommand` — used only when nothing above produced a
 *      command. A gate with no script yields no command and a line in
 *      `nothingToRun`; no generic command is invented.
 *
 * A pipeline gate is a `command`-type step that is required and carries a
 * concrete command (no `<placeholder>` tokens) — this excludes optional review
 * steps, context builds, and generative/spec steps (which take arguments) while
 * keeping the real post-change gates. Rules carry no verification field, so
 * they are intentionally not a source here.
 *
 * Package-manager templating: any command may use a `<pm-run>` or `<pm>`
 * placeholder that is substituted with the project's detected package manager
 * at consume time (e.g. a pack playbook ships `<pm-run> test` and it resolves
 * to `bun run test` / `npm run test` / `pnpm test` per the target repo) by
 * `expandPackageManagerPlaceholders`, the workspace-command builder's
 * substitution. The substitution runs before the placeholder-exclusion check,
 * so a templated gate survives while a truly generative `<task>` step is still
 * dropped. In a repository whose manager is ambiguous a templated command is
 * left out and `nothingToRun` says why.
 *
 * Deterministic, order-preserving, deduped. No commands are executed.
 */
export function resolveVerificationCommandSet(
  inspection: ISharkcraftInspection,
  options: {
    readonly pipelineIds?: readonly string[];
    readonly knowledgeDefaults?: readonly string[];
    readonly fallbackGates?: readonly WorkspaceGate[];
  } = {},
): IVerificationCommandSet {
  const ws = inspection.workspace;
  const nothingToRun: string[] = [];
  const expand = (raw: string): string | undefined => {
    const out = expandPackageManagerPlaceholders(raw, ws);
    if (out === undefined) {
      nothingToRun.push(`${raw}: nothing to run — ${ambiguousPackageManagerReason(ws)}`);
    }
    return out;
  };

  const fromPipelines: string[] = [];
  for (const id of options.pipelineIds ?? []) {
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) continue;
    for (const step of pipeline.steps) {
      if (step.type !== PipelineStepType.Command) continue;
      if (step.required === false) continue;
      for (const raw of step.cliCommands ?? []) {
        const cmd = expand(raw.trim());
        if (cmd !== undefined && cmd.length > 0 && !cmd.includes('<')) fromPipelines.push(cmd);
      }
    }
  }
  if (fromPipelines.length > 0) return { commands: dedupe(fromPipelines), nothingToRun };

  const cfg = inspection.config as
    | { verificationCommands?: ReadonlyArray<{ command?: string }> }
    | null;
  const fromConfig: string[] = [];
  for (const vc of cfg?.verificationCommands ?? []) {
    const cmd = expand(vc?.command?.trim() ?? '');
    if (cmd !== undefined && cmd.length > 0) fromConfig.push(cmd);
  }
  if (fromConfig.length > 0) return { commands: dedupe(fromConfig), nothingToRun };

  const fromDefaults = (options.knowledgeDefaults ?? [])
    .map((c) => expand(c))
    .filter((c): c is string => c !== undefined);
  if (fromDefaults.length > 0 || (options.fallbackGates ?? []).length === 0) {
    return { commands: dedupe(fromDefaults), nothingToRun };
  }

  if (!ws?.projectRoot) {
    return {
      commands: [],
      nothingToRun: [...nothingToRun, 'no workspace was inspected, so no gate command can be built'],
    };
  }
  const gates = resolveWorkspaceGates(ws as IWorkspaceCommandContext, options.fallbackGates ?? []);
  return { commands: dedupe(gates.displays), nothingToRun: [...nothingToRun, ...gates.nothingToRun] };
}

/** The commands of {@link resolveVerificationCommandSet}, for callers that print no "nothing to run" line. */
export function resolveVerificationCommands(
  inspection: ISharkcraftInspection,
  options: {
    readonly pipelineIds?: readonly string[];
    readonly knowledgeDefaults?: readonly string[];
    readonly fallbackGates?: readonly WorkspaceGate[];
  } = {},
): string[] {
  return [...resolveVerificationCommandSet(inspection, options).commands];
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
