import type { WorkspaceCommandRefusalCode } from './workspace-command-refusal-code.ts';

/** "Nothing to run, and why." */
export interface IWorkspaceCommandRefusal {
  readonly code: WorkspaceCommandRefusalCode;
  /** One sentence, written to be printed where the command would have been. */
  readonly reason: string;
}
