import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/** The sentence printed in place of a command when the repository's manager is ambiguous. */
export function ambiguousPackageManagerReason(
  ws: Pick<IWorkspaceCommandContext, 'packageManager'> | undefined,
): string {
  const candidates = ws?.packageManager?.ambiguous?.join(' and ') ?? 'several package managers';
  return (
    `the repository has the lockfiles of ${candidates} and package.json declares no "packageManager": ` +
    'no command is printed; declare "packageManager" in package.json (or remove the stale lockfile)'
  );
}
