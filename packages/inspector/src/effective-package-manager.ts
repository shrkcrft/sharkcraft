import { PackageManager, WorkspaceProfile } from '@shrkcrft/workspace';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * The manager a command is built for: the detected one; for a repository that
 * names none, Bun when the workspace profile says it runs on Bun, else npm.
 * An ambiguous repository has none (`undefined`): no command is built.
 */
export function effectivePackageManager(
  ws: Pick<IWorkspaceCommandContext, 'packageManager' | 'profiles'> | undefined,
): PackageManager | undefined {
  if (ws?.packageManager?.ambiguous) return undefined;
  const detected = ws?.packageManager?.manager;
  if (detected && detected !== PackageManager.Unknown) return detected;
  if (ws?.profiles?.includes(WorkspaceProfile.HasBun)) return PackageManager.Bun;
  return PackageManager.Npm;
}
