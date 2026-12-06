import { existsSync, readFileSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IOwningProject } from './i-owning-project.ts';
import { OwningProjectSource } from './owning-project-source.ts';

function readJsonName(file: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown };
    return typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function projectName(dir: string): string {
  return (
    readJsonName(nodePath.join(dir, 'project.json')) ??
    readJsonName(nodePath.join(dir, 'package.json')) ??
    nodePath.basename(dir)
  );
}

/**
 * Which project owns `path`?
 *
 * Walks from the path's directory up to `workspaceRoot` and stops at the
 * nearest directory that holds a `project.json` or a `package.json`. A
 * directory holding both is ONE project, named by `project.json`'s `name`,
 * then `package.json`'s, then the directory name. The workspace root's own
 * `package.json` / `project.json` never make a project: a file under no other
 * project belongs to the workspace root.
 *
 * `path` may be absolute or relative to `workspaceRoot`, a file or a
 * directory, and need not exist. Returns `null` for a path outside the
 * workspace root.
 */
export function resolveOwningProject(workspaceRoot: string, path: string): IOwningProject | null {
  const root = nodePath.resolve(workspaceRoot);
  const target = nodePath.resolve(root, path);
  const rel = nodePath.relative(root, target);
  if (rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) return null;

  // A path that is itself a project directory is owned by that project; a file
  // starts from its parent directory.
  let dir = existsSync(target) && !isFile(target) ? target : nodePath.dirname(target);
  while (dir !== root) {
    const hasProject = existsSync(nodePath.join(dir, 'project.json'));
    const hasPackage = existsSync(nodePath.join(dir, 'package.json'));
    if (hasProject || hasPackage) {
      return {
        name: projectName(dir),
        absoluteRoot: dir,
        root: nodePath.relative(root, dir).split(nodePath.sep).join('/'),
        source: hasProject ? OwningProjectSource.ProjectJson : OwningProjectSource.PackageJson,
      };
    }
    const parent = nodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {
    name: projectName(root),
    absoluteRoot: root,
    root: '.',
    source: OwningProjectSource.WorkspaceRoot,
  };
}

function isFile(p: string): boolean {
  try {
    return !statSync(p).isDirectory();
  } catch {
    return true;
  }
}
