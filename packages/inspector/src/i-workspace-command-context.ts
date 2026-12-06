import type { IWorkspaceSummary } from '@shrkcrft/workspace';

/**
 * What the builder reads of the workspace: the detector's result and the root
 * `package.json` scripts, both already on `IWorkspaceSummary`.
 */
export type IWorkspaceCommandContext = Pick<
  IWorkspaceSummary,
  'projectRoot' | 'packageManager' | 'scripts' | 'profiles'
>;
