import { PackageManager } from '@shrkcrft/workspace';
import { effectivePackageManager } from './effective-package-manager.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * Replace the package-manager placeholders of a command TEMPLATE (a pack
 * playbook, a pipeline `cliCommands` entry, a config `verificationCommands`
 * entry) with the repository's manager. This is the substitution half of the
 * workspace-command builder: the manager's spelling lives in one place.
 *
 * `<pm-run>` → the run-prefix (`bun run`, `npm run`, `pnpm run`, `yarn run` — with `run`,
 * so a script named like a manager built-in such as `publish` is run as the script); `<pm>` →
 * the bare manager name. A template without a `<pm` token is returned as it is
 * and the workspace is not read. Returns `undefined` when the repository's
 * manager is ambiguous (several lockfiles, no `packageManager` field): no
 * command is printed then.
 *
 * The result is a template's text, not a built command: the template is the
 * author's own, so its script or binary is not checked
 * (`WorkspaceBinaryCheck.NotChecked`).
 */
export function expandPackageManagerPlaceholders(
  command: string,
  ws: Pick<IWorkspaceCommandContext, 'packageManager' | 'profiles'> | undefined,
): string | undefined {
  if (!command.includes('<pm')) return command;
  const manager = effectivePackageManager(ws);
  if (manager === undefined) return undefined;
  return command.replaceAll('<pm-run>', runPrefix(manager)).replaceAll('<pm>', manager);
}

function runPrefix(manager: PackageManager): string {
  switch (manager) {
    case PackageManager.Bun:
      return 'bun run';
    case PackageManager.Pnpm:
      return 'pnpm run';
    case PackageManager.Yarn:
      return 'yarn run';
    default:
      return 'npm run';
  }
}
