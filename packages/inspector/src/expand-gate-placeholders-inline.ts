import { expandGatePlaceholders } from './expand-gate-placeholders.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * `expandGatePlaceholders` for a plain list of printable lines: a gate the
 * repository has no command for appears where its command would have, as
 * `<gate>: nothing to run — <why>`, so the list never silently shortens.
 */
export function expandGatePlaceholdersInline(
  entries: readonly string[],
  ws: IWorkspaceCommandContext | undefined,
): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    const one = expandGatePlaceholders([entry], ws);
    out.push(...one.entries, ...one.nothingToRun);
  }
  return out;
}
