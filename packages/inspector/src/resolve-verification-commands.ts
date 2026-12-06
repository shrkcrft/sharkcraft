import { PipelineStepType } from '@shrkcrft/pipelines';
import { ambiguousPackageManagerReason } from './ambiguous-package-manager-reason.ts';
import { expandPackageManagerPlaceholders } from './expand-package-manager-placeholders.ts';
import type { IVerificationCommandSet } from './i-verification-command-set.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import { expandGatePlaceholders } from './expand-gate-placeholders.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';

/**
 * Resolve the verification commands an agent should run after a task, grounded
 * in the pack rather than a generic default. Precedence (first non-empty wins):
 *
 *   1. The matched pipeline's command-type gate steps — the gates the pipeline
 *      author actually declared for this class of work (e.g. the engine
 *      `feature-dev` pipeline's typecheck and test steps).
 *   2. The project's `sharkcraft.config.ts verificationCommands[]` — the
 *      trusted, repo-wide gate set (the same source `apply --validate` runs).
 *   3. The caller-supplied knowledge action-hint defaults — used only when
 *      neither of the above declares anything.
 *      A default may be a `<gate:test>` / `<gate:typecheck>` … token: it
 *      becomes the repository's own script for that gate, built by
 *      `buildWorkspaceCommand`. A gate with no script yields no command and a
 *      line in `nothingToRun`; no generic command is invented.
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
  } = {},
): IVerificationCommandSet {
  const ws = inspection.workspace;
  const nothingToRun: string[] = [];
  const expand = (raw: string): string | undefined => {
    const pm = expandPackageManagerPlaceholders(raw, ws);
    if (pm === undefined) {
      nothingToRun.push(`${raw}: nothing to run — ${ambiguousPackageManagerReason(ws)}`);
      return undefined;
    }
    // A `<gate:…>` token is the repository's own script for that gate.
    const gated = expandGatePlaceholders([pm], ws as IWorkspaceCommandContext | undefined);
    nothingToRun.push(...gated.nothingToRun);
    return gated.entries[0];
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

  // Tier 3: the caller's defaults. A `<gate:…>` token in them is the repository's
  // own command for that gate (`expandGatePlaceholders`), or a "nothing to run" line.
  const fromDefaults = (options.knowledgeDefaults ?? [])
    .map((c) => expand(c))
    .filter((c): c is string => c !== undefined);
  return { commands: dedupe(fromDefaults), nothingToRun };
}

/** The commands of {@link resolveVerificationCommandSet}, for callers that print no "nothing to run" line. */
export function resolveVerificationCommands(
  inspection: ISharkcraftInspection,
  options: {
    readonly pipelineIds?: readonly string[];
    readonly knowledgeDefaults?: readonly string[];
  } = {},
): string[] {
  return [...resolveVerificationCommandSet(inspection, options).commands];
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
