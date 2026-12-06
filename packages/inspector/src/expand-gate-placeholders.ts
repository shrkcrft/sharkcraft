import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import { resolveWorkspaceGates } from './resolve-workspace-gates.ts';
import { WorkspaceGate } from './workspace-gate.ts';

const GATE_TOKEN = /<gate:([a-z-]+)>/g;
const GATES = new Set<string>(Object.values(WorkspaceGate));

/**
 * Static text (a contract template, a role view, a recipe) cannot know the
 * repository's commands. It names a gate instead, as `<gate:test>`,
 * `<gate:typecheck>`, `<gate:build>`, `<gate:install>` or
 * `<gate:release-preflight>`, and the printer that has the workspace expands
 * it here through `resolveWorkspaceGates` (so through `buildWorkspaceCommand`).
 *
 * - An entry that IS one token becomes the gate's command, or is left out with
 *   a `nothingToRun` line saying why the repository has none.
 * - A token inside a sentence becomes the command, or `(no <gate> script)`.
 * - Without a workspace the text is returned untouched: the token stays a
 *   token, never a guessed command.
 */
export function expandGatePlaceholders(
  entries: readonly string[],
  ws: IWorkspaceCommandContext | undefined,
): { readonly entries: string[]; readonly nothingToRun: string[] } {
  if (!ws?.projectRoot) return { entries: [...entries], nothingToRun: [] };
  const out: string[] = [];
  const nothingToRun: string[] = [];
  const cache = new Map<string, { display?: string; why?: string }>();
  const resolve = (gate: string): { display?: string; why?: string } => {
    const hit = cache.get(gate);
    if (hit) return hit;
    const r = resolveWorkspaceGates(ws, [gate as WorkspaceGate]);
    const value = r.displays[0] !== undefined ? { display: r.displays[0] } : { why: r.nothingToRun[0] ?? `${gate}: nothing to run` };
    cache.set(gate, value);
    return value;
  };
  for (const entry of entries) {
    const whole = /^<gate:([a-z-]+)>$/.exec(entry);
    if (whole && GATES.has(whole[1]!)) {
      const r = resolve(whole[1]!);
      if (r.display !== undefined) out.push(r.display);
      else nothingToRun.push(r.why!);
      continue;
    }
    out.push(
      entry.replace(GATE_TOKEN, (token, gate: string) => {
        if (!GATES.has(gate)) return token;
        const r = resolve(gate);
        return r.display ?? `(no ${gate} script)`;
      }),
    );
  }
  return { entries: out, nothingToRun };
}
