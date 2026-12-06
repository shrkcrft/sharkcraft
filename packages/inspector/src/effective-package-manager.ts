import { PackageManager } from '@shrkcrft/workspace';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * The manager commands are built for: the detected one (the `packageManager`
 * field, then a lockfile). `undefined` when the repository is ambiguous.
 *
 * A repository with NEITHER a field nor a lockfile has no evidence of its
 * manager. Running a package.json script needs none (npm runs scripts without
 * a lockfile), so script, binary and member commands fall back to npm; an
 * install does not, and is refused (see `hasPackageManagerEvidence`). Profile
 * signals such as `has-bun` (a dependency on `bun` / `@types/bun`) are not
 * evidence of the manager either, and are not read here.
 */
export function effectivePackageManager(
  ws: Pick<IWorkspaceCommandContext, 'packageManager'> | undefined,
): PackageManager | undefined {
  if (ws?.packageManager?.ambiguous) return undefined;
  const detected = ws?.packageManager?.manager;
  if (detected && detected !== PackageManager.Unknown) return detected;
  return PackageManager.Npm;
}

/** True when the repository's manager was read from the `packageManager` field or a lockfile. */
export function hasPackageManagerEvidence(
  ws: Pick<IWorkspaceCommandContext, 'packageManager'> | undefined,
): boolean {
  const detected = ws?.packageManager?.manager;
  return detected !== undefined && detected !== PackageManager.Unknown;
}
