import type { IKnowledgeEntry } from '@shrkcrft/knowledge';
import { expandTokenCommands } from './expand-token-commands.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

type HintCommand = string | { command: string };

/**
 * The entry as a printer should show it: placeholder-bearing action-hint
 * `commands` and `verificationCommands` are expanded through the one expansion
 * path (`expandConfiguredCommand`); one that cannot be built is left out. An
 * entry with no placeholder is returned as it is.
 */
export function expandKnowledgeEntryCommands(
  entry: IKnowledgeEntry,
  ws: IWorkspaceCommandContext | undefined,
): IKnowledgeEntry {
  const hints = entry.actionHints;
  if (!hints) return entry;
  const commands = (hints.commands ?? []) as readonly HintCommand[];
  const verification = hints.verificationCommands ?? [];
  const text = (c: HintCommand): string => (typeof c === 'string' ? c : c.command);
  if (![...commands.map(text), ...verification].some((c) => /<gate:[a-z-]+>|<pm-run>|<pm>/.test(c))) return entry;
  const keptCommands = commands.flatMap((c) => {
    const r = expandTokenCommands([text(c)], ws).commands;
    if (r.length === 0) return [];
    return [typeof c === 'string' ? r[0]! : { ...c, command: r[0]! }];
  });
  return {
    ...entry,
    actionHints: {
      ...hints,
      ...(hints.commands ? { commands: keptCommands as never } : {}),
      ...(hints.verificationCommands ? { verificationCommands: expandTokenCommands(verification, ws).commands } : {}),
    },
  } as IKnowledgeEntry;
}

/** {@link expandKnowledgeEntryCommands} over a list. */
export function expandKnowledgeEntriesCommands(
  entries: readonly IKnowledgeEntry[],
  ws: IWorkspaceCommandContext | undefined,
): IKnowledgeEntry[] {
  return entries.map((e) => expandKnowledgeEntryCommands(e, ws));
}
