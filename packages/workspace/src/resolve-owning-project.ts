import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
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
 * Two passes from the path's directory up to `workspaceRoot`: the nearest
 * directory with a `project.json`; only when there is none, the nearest with a
 * `package.json`. A directory holding both is ONE project, named by
 * `project.json`'s `name`, then `package.json`'s, then the directory name. The workspace root's own
 * `package.json` / `project.json` never make a project: a file under no other
 * project belongs to the workspace root.
 *
 * `path` may be absolute or relative to `workspaceRoot`, a file or a
 * directory, and need not exist. Returns `null` for a path outside the
 * workspace root, decided on real paths (a symlink that leaves the root is
 * outside it).
 */
export function resolveOwningProject(workspaceRoot: string, path: string): IOwningProject | null {
  // Containment is decided on REAL paths: a symlinked directory that leaves the
  // root must not be read through, and a path outside the workspace has no owner.
  const root = realpathOrSelf(nodePath.resolve(workspaceRoot));
  const target = realpathOfExistingPrefix(nodePath.resolve(workspaceRoot, path));
  const rel = nodePath.relative(root, target);
  if (rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) return null;

  // A path that is itself a project directory is owned by that project; a file
  // starts from its parent directory.
  const start = existsSync(target) && !isFile(target) ? target : nodePath.dirname(target);
  // Two passes, as AD-9 reads: the nearest ancestor with a `project.json`; only
  // when there is none, the nearest with a `package.json` (the root's own never
  // counts). So a `package.json` inside an Nx project does not take its files.
  for (const [file, source] of [
    ['project.json', OwningProjectSource.ProjectJson],
    ['package.json', OwningProjectSource.PackageJson],
  ] as const) {
    let dir = start;
    while (dir !== root) {
      if (existsSync(nodePath.join(dir, file))) {
        return {
          name: projectName(dir),
          absoluteRoot: dir,
          root: nodePath.relative(root, dir).split(nodePath.sep).join('/'),
          source,
        };
      }
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return {
    name: projectName(root),
    absoluteRoot: root,
    root: '.',
    source: OwningProjectSource.WorkspaceRoot,
  };
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The real path of the longest existing prefix of `p`, with the not-yet-existing rest appended. */
function realpathOfExistingPrefix(p: string): string {
  let existing = p;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = nodePath.dirname(existing);
    if (parent === existing) return p;
    rest.unshift(nodePath.basename(existing));
    existing = parent;
  }
  return nodePath.join(realpathOrSelf(existing), ...rest);
}

function isFile(p: string): boolean {
  try {
    return !statSync(p).isDirectory();
  } catch {
    return true;
  }
}
