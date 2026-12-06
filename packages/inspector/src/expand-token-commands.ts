import { expandConfiguredCommand } from './expand-configured-command.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/** A `<gate:…>` or package-manager placeholder in a command text. */
const HAS_TOKEN = /<gate:[a-z-]+>|<pm-run>|<pm>/;

/**
 * Expand the placeholder-bearing texts of a command list through
 * {@link expandConfiguredCommand} (the one expansion path); a text with no
 * placeholder is the author's own and is left exactly as written. A text that
 * cannot be built is dropped from `commands`, and its reason goes to
 * `nothingToRun`: a command list never holds prose.
 */
export function expandTokenCommands(
  commands: readonly string[],
  ws: IWorkspaceCommandContext | undefined,
): { readonly commands: string[]; readonly nothingToRun: string[] } {
  const out: string[] = [];
  const nothingToRun: string[] = [];
  for (const raw of commands) {
    if (!HAS_TOKEN.test(raw)) {
      out.push(raw);
      continue;
    }
    const expanded = expandConfiguredCommand(raw.trim(), ws);
    nothingToRun.push(...expanded.nothingToRun);
    if (expanded.entry !== undefined) out.push(expanded.entry.command);
  }
  return { commands: out, nothingToRun };
}
