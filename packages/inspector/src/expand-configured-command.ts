import { quoteIfUnprintable, renderPosixCommand } from '@shrkcrft/shared';
import { ambiguousPackageManagerReason } from './ambiguous-package-manager-reason.ts';
import { buildWorkspaceCommand } from './build-workspace-command.ts';
import { expandGatePlaceholders } from './expand-gate-placeholders.ts';
import { expandPackageManagerPlaceholders } from './expand-package-manager-placeholders.ts';
import type { IVerificationCommandEntry } from './i-verification-command-set.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import { NOT_CHECKED_MARK } from './not-checked-mark.ts';
import { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';

// No `~`: a shell expands a leading one (and one after `=` or `:`).
const PLAIN_WORD = /^(?:<pm-run>|<pm>|[A-Za-z0-9_@%+=:,./-]+)$/;

/** Any line break a shell or an editor reads as one. */
const LINE_BREAK = /[\n\r\u2028\u2029\v\f]/;

/** The script a text starts with: `<pm-run> S` or `<pm> run S`, followed by any character that cannot be part of a script name, or the end. */
const LEADING_SCRIPT = /^(?:<pm-run>|<pm> run) ([A-Za-z0-9_@%+=:,./-]+)(?![A-Za-z0-9_@%+=:,./-])/;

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

/** What one configured command text became: the entry to print, or the reason there is none. */
export interface IExpandedConfiguredCommand {
  readonly entry?: IVerificationCommandEntry;
  readonly nothingToRun: readonly string[];
}

/**
 * THE expansion of a command text that comes from configuration, a pack, a
 * preset or a knowledge entry (pipeline `cliCommands`, `verificationCommands`,
 * action hints). Every consumer that prints such a text calls this, so
 * `<gate:…>`, `<pm-run>` and `<pm>` never reach the output raw.
 *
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
export function expandConfiguredCommand(
  raw: string,
  ws: IWorkspaceCommandContext | undefined,
): IExpandedConfiguredCommand {
  const nothingToRun: string[] = [];
  const wsContext = ws;
  const done = (entry?: IVerificationCommandEntry): IExpandedConfiguredCommand => ({ ...(entry ? { entry } : {}), nothingToRun });
  const inner = (): IVerificationCommandEntry | undefined => {
    // One command text is one line: a mark after the last line would leave the earlier ones live and unmarked.
    if (LINE_BREAK.test(raw)) {
      nothingToRun.push(`${quoteIfUnprintable(raw)}: nothing to run — a command text with a line break is not one command`);
      return undefined;
    }
    // A placeholder cannot be expanded without a workspace, and is never printed raw.
    if (!ws?.projectRoot && /<gate:[a-z-]+>|<pm-run>|<pm>/.test(raw)) {
      nothingToRun.push(`${quoteIfUnprintable(raw)}: nothing to run — no workspace was inspected`);
      return undefined;
    }
    const pm = expandPackageManagerPlaceholders(raw, ws);
    if (pm === undefined) {
      nothingToRun.push(`${quoteIfUnprintable(raw)}: nothing to run — ${ambiguousPackageManagerReason(ws)}`);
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
    if (words === undefined) {
      // A tail never hides a missing script: `<pm-run> nosuch && curl x` is dropped like `<pm-run> nosuch`.
      const lead = LEADING_SCRIPT.exec(raw)?.[1];
      if (lead !== undefined && !lead.startsWith('-') && wsContext?.projectRoot) {
        const built = buildWorkspaceCommand(wsContext, { kind: WorkspaceCommandKind.Script, name: lead, args: [] });
        if (!built.ok) {
          nothingToRun.push(`${quoteIfUnprintable(raw)}: nothing to run — ${built.refusal.reason}`);
          return undefined;
        }
      }
      return marked();
    }
    const scriptAt = words[0] === '<pm-run>' ? 1 : words[0] === '<pm>' && words[1] === 'run' ? 2 : -1;
    const script = scriptAt > 0 ? words[scriptAt] : undefined;
    if (script !== undefined && !script.startsWith('-') && wsContext?.projectRoot) {
      const args = words.slice(scriptAt + 1);
      if (args[0] === '--') args.shift();
      const built = buildWorkspaceCommand(wsContext, { kind: WorkspaceCommandKind.Script, name: script, args });
      if (!built.ok) {
        nothingToRun.push(`${quoteIfUnprintable(raw)}: nothing to run — ${built.refusal.reason}`);
        return undefined;
      }
      return { command: renderPosixCommand(built.command.argv) };
    }
    if (words[0] === 'shrk') return { command: pm };
    return marked();
  };
  return done(inner());
}
