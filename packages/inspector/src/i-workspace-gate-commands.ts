import type { IWorkspaceCommand } from './i-workspace-command.ts';

/** The commands the repository can run for a set of gates, and why the rest are absent. */
export interface IWorkspaceGateCommands {
  readonly commands: readonly IWorkspaceCommand[];
  /** `display` of each command, in order: what a printer writes. */
  readonly displays: readonly string[];
  /** One printable line per gate with no command: `<gate>: nothing to run — <reason>`. */
  readonly nothingToRun: readonly string[];
}
