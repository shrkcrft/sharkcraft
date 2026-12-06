import type { IPlaybook } from './playbook-registry.ts';
import { expandTokenCommands } from './expand-token-commands.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * A copy of the playbook whose step `commands` and `verificationCommands` are
 * the repository's own (`expandConfiguredCommand`, with `all: true`): a
 * placeholder is built, plain or tailed pack text is marked not-checked, and a
 * text that cannot be built is left out and named in `nothingToRun`
 * (`<step id>: <reason>`). Printers that tell a reader to RUN a playbook call
 * this before they build a runbook, preview or script; a definition display
 * prints the stored playbook instead.
 */
export function expandPlaybookCommands(
  playbook: IPlaybook,
  ws: IWorkspaceCommandContext | undefined,
): { readonly playbook: IPlaybook; readonly nothingToRun: string[] } {
  const nothingToRun: string[] = [];
  const steps = (Array.isArray(playbook.steps) ? playbook.steps : []).map((step) => {
    let next = step;
    for (const key of ['commands', 'verificationCommands'] as const) {
      const texts = step[key];
      if (!texts || texts.length === 0) continue;
      const r = expandTokenCommands(texts, ws, { all: true });
      for (const line of r.nothingToRun) {
        // `<what>: nothing to run — <reason>` becomes `<step> (<what>): <reason>`, so the words appear once.
        const m = /^(.*?): nothing to run — (.*)$/s.exec(line);
        nothingToRun.push(m ? `${step.id} (${m[1]}): ${m[2]}` : `${step.id}: ${line}`);
      }
      next = { ...next, [key]: r.commands };
    }
    return next;
  });
  return { playbook: { ...playbook, steps }, nothingToRun };
}
