import { PipelineStepType } from '@shrkcrft/pipelines';
import { renderPosixCommand } from '@shrkcrft/shared';
import { ambiguousPackageManagerReason } from './ambiguous-package-manager-reason.ts';
import { expandPackageManagerPlaceholders } from './expand-package-manager-placeholders.ts';
import type { IVerificationCommandEntry, IVerificationCommandSet } from './i-verification-command-set.ts';
import { buildWorkspaceCommand } from './build-workspace-command.ts';
import { NOT_CHECKED_MARK } from './not-checked-mark.ts';
import { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';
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
 * Commands from configuration or a pack that the builder cannot check are
 * printed marked (`NOT_CHECKED_MARK`) and carry `WorkspaceBinaryCheck.NotChecked`
 * on their entry.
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
  const wsContext = ws as IWorkspaceCommandContext | undefined;

  /**
   * One command text of a pipeline, the config or the caller's defaults. Only
   * a WHOLE text of one of these shapes is printed unmarked:
   *
   *  - exactly one `<gate:…>` token: the repository's own script for the gate
   *    (built);
   *  - `<pm-run> <script> [args]` / `<pm> run <script> [args]`: the script must
   *    exist in package.json (the builder's check); a missing one is "nothing
   *    to run". What is printed is the builder's own command for that script,
   *    not the template's text, so the arguments reach the script (npm gets
   *    them after `--`; a template's own leading `--` is dropped) and a script
   *    named like a manager built-in (`publish`) is run as the script;
   *  - `shrk [args]`: a SharkCraft verb, not a workspace command.
   *
   * The arguments must be plain words (single spaces, no shell metacharacters),
   * so a checked-looking prefix can never carry an unchecked tail
   * (`<pm-run> test && curl …`). Anything else is configured text the builder
   * cannot check: it is printed marked `NOT_CHECKED_MARK`, with the
   * `NotChecked` state on its entry.
   */
  const expand = (raw: string): IVerificationCommandEntry | undefined => {
    const pm = expandPackageManagerPlaceholders(raw, ws);
    if (pm === undefined) {
      nothingToRun.push(`${raw}: nothing to run — ${ambiguousPackageManagerReason(ws)}`);
      return undefined;
    }
    const marked = (): IVerificationCommandEntry => ({ command: `${pm}${NOT_CHECKED_MARK}`, check: WorkspaceBinaryCheck.NotChecked });
    if (/^<gate:[a-z-]+>$/.test(raw)) {
      const gated = expandGatePlaceholders([raw], wsContext);
      nothingToRun.push(...gated.nothingToRun);
      const text = gated.entries[0];
      return text === undefined ? undefined : { command: text };
    }
    const words = plainWords(raw);
    if (words === undefined) return marked();
    const scriptAt = words[0] === '<pm-run>' ? 1 : words[0] === '<pm>' && words[1] === 'run' ? 2 : -1;
    const script = scriptAt > 0 ? words[scriptAt] : undefined;
    if (script !== undefined && !script.startsWith('-') && wsContext?.projectRoot) {
      const args = words.slice(scriptAt + 1);
      if (args[0] === '--') args.shift();
      const built = buildWorkspaceCommand(wsContext, { kind: WorkspaceCommandKind.Script, name: script, args });
      if (!built.ok) {
        nothingToRun.push(`${raw}: nothing to run — ${built.refusal.reason}`);
        return undefined;
      }
      return { command: renderPosixCommand(built.command.argv) };
    }
    if (words[0] === 'shrk') return { command: pm };
    return marked();
  };
  const finish = (entries: readonly IVerificationCommandEntry[]): IVerificationCommandSet => {
    const seen = new Set<string>();
    const unique = entries.filter((e) => (seen.has(e.command) ? false : (seen.add(e.command), true)));
    return { commands: unique.map((e) => e.command), entries: unique, nothingToRun };
  };

  const fromPipelines: IVerificationCommandEntry[] = [];
  for (const id of options.pipelineIds ?? []) {
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) continue;
    for (const step of pipeline.steps) {
      if (step.type !== PipelineStepType.Command) continue;
      if (step.required === false) continue;
      for (const raw of step.cliCommands ?? []) {
        const entry = expand(raw.trim());
        if (entry === undefined || entry.command.length === 0) continue;
        // A generative step carries a `<placeholder>`; the mark never does.
        if (entry.command.replace(NOT_CHECKED_MARK, '').includes('<')) continue;
        fromPipelines.push(entry);
      }
    }
  }
  if (fromPipelines.length > 0) return finish(fromPipelines);

  const cfg = inspection.config as
    | { verificationCommands?: ReadonlyArray<{ command?: string }> }
    | null;
  const fromConfig: IVerificationCommandEntry[] = [];
  for (const vc of cfg?.verificationCommands ?? []) {
    const entry = expand(vc?.command?.trim() ?? '');
    if (entry !== undefined && entry.command.length > 0) fromConfig.push(entry);
  }
  if (fromConfig.length > 0) return finish(fromConfig);

  // Tier 3: the caller's defaults (gate tokens, `shrk` verbs, or knowledge action hints).
  return finish(
    (options.knowledgeDefaults ?? [])
      .map((c) => expand(c))
      .filter((e): e is IVerificationCommandEntry => e !== undefined),
  );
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

// No `~`: a shell expands a leading one (and one after `=` or `:`).
const PLAIN_WORD = /^(?:<pm-run>|<pm>|[A-Za-z0-9_@%+=:,./-]+)$/;

/**
 * The words of a command text when it is plain: words separated by single
 * spaces, each a placeholder or made only of characters a POSIX shell reads
 * literally. `undefined` for anything else (a quote, `$`, a backtick, `;`,
 * `&`, `|`, a redirection, a glob, a tab or newline, a gate token mid-text).
 */
function plainWords(text: string): string[] | undefined {
  if (text.length === 0) return undefined;
  const words = text.split(' ');
  return words.every((w) => PLAIN_WORD.test(w)) ? words : undefined;
}
