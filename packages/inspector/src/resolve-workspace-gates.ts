import { buildWorkspaceCommand } from './build-workspace-command.ts';
import type { IWorkspaceCommand } from './i-workspace-command.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import type { IWorkspaceGateCommands } from './i-workspace-gate-commands.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';
import { WorkspaceCommandRefusalCode } from './workspace-command-refusal-code.ts';
import { WorkspaceGate } from './workspace-gate.ts';

/** The package.json script names that stand for a gate, best first. */
const GATE_SCRIPTS: Readonly<Record<Exclude<WorkspaceGate, WorkspaceGate.Install>, readonly string[]>> = {
  [WorkspaceGate.Test]: ['test'],
  [WorkspaceGate.Typecheck]: ['typecheck', 'type-check', 'check-types'],
  [WorkspaceGate.Build]: ['build'],
  [WorkspaceGate.ReleasePreflight]: ['release:preflight'],
};

/**
 * The commands THIS repository runs for each requested gate, built by
 * `buildWorkspaceCommand` from its own `package.json` scripts: `Test` is its
 * `test` script, `Typecheck` its `typecheck` script, and so on. A gate the
 * repository has no script for yields no command and a line saying why;
 * nothing is guessed from a toolchain the repository does not declare.
 *
 * `files` are appended to the `Test` gate as path arguments (`<pm> run test --
 * <files>`), which the repository's test script may or may not honour.
 */
export function resolveWorkspaceGates(
  ws: IWorkspaceCommandContext | undefined,
  gates: readonly WorkspaceGate[],
  options: { readonly files?: readonly string[] } = {},
): IWorkspaceGateCommands {
  const commands: IWorkspaceCommand[] = [];
  const nothingToRun: string[] = [];
  if (!ws?.projectRoot) {
    return {
      commands,
      displays: [],
      nothingToRun: [...new Set(gates)].map((g) => `${g}: nothing to run — no workspace was inspected`),
    };
  }
  const seen = new Set<string>();
  for (const gate of gates) {
    if (seen.has(gate)) continue;
    seen.add(gate);
    if (gate === WorkspaceGate.Install) {
      const r = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install });
      if (r.ok) commands.push(r.command);
      else nothingToRun.push(`${gate}: nothing to run — ${r.refusal.reason}`);
      continue;
    }
    const names = GATE_SCRIPTS[gate];
    let lastReason = '';
    let built = false;
    for (const name of names) {
      const r = buildWorkspaceCommand(ws, {
        kind: WorkspaceCommandKind.Script,
        name,
        ...(gate === WorkspaceGate.Test && options.files && options.files.length > 0
          ? { paths: options.files }
          : {}),
      });
      if (r.ok) {
        commands.push(r.command);
        built = true;
        break;
      }
      lastReason = names.length > 1 ? `package.json has none of the scripts ${names.map((n) => `"${n}"`).join(', ')}` : r.refusal.reason;
      if (r.refusal.code !== WorkspaceCommandRefusalCode.ScriptMissing) {
        lastReason = r.refusal.reason;
        break;
      }
    }
    if (!built) nothingToRun.push(`${gate}: nothing to run — ${lastReason}`);
  }
  return { commands, displays: commands.map((c) => c.display), nothingToRun };
}
