import type { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import type { WorkspaceDisplayShell } from './workspace-display-shell.ts';

/** A command for the target workspace, as data. Nothing here has been run. */
export interface IWorkspaceCommand {
  /** Absolute directory the command runs in. */
  readonly cwd: string;
  /** The program and its arguments, one element each; no shell is involved. */
  readonly argv: readonly string[];
  /** `cd <cwd> && <argv>`, quoted for the shell named by `displayShell`. */
  readonly display: string;
  readonly displayShell: WorkspaceDisplayShell;
  /** Set on binary commands only. */
  readonly binary?: WorkspaceBinaryCheck;
}
