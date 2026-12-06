import type { IWorkspaceCommand } from './i-workspace-command.ts';
import type { IWorkspaceCommandRefusal } from './i-workspace-command-refusal.ts';

/** A command, or the reason there is none. */
export type WorkspaceCommandResult =
  | { readonly ok: true; readonly command: IWorkspaceCommand }
  | { readonly ok: false; readonly refusal: IWorkspaceCommandRefusal };
