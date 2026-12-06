import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { detectPackageManager, type IPackageJson } from '@shrkcrft/workspace';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * A pack directory as a workspace for `buildWorkspaceCommand`: its OWN
 * package.json (scripts) and its own lockfile / `packageManager` field decide
 * the manager, not the repository the pack happens to sit in.
 */
export function packWorkspaceContext(packageRoot: string): IWorkspaceCommandContext {
  let pkg: IPackageJson | null = null;
  const file = nodePath.join(packageRoot, 'package.json');
  if (existsSync(file)) {
    try {
      pkg = JSON.parse(readFileSync(file, 'utf8')) as IPackageJson;
    } catch {
      pkg = null;
    }
  }
  return {
    projectRoot: packageRoot,
    packageManager: detectPackageManager(packageRoot, pkg),
    // The pack's package.json is content: a non-object `scripts` is no scripts.
    scripts: isPlainObject(pkg?.scripts) ? (pkg!.scripts as Record<string, string>) : {},
    profiles: [],
  };
}

function isPlainObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
