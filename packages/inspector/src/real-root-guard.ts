import { lstatSync, realpathSync } from 'node:fs';
import * as nodePath from 'node:path';

/** The strict rule: the real path of `join(realRoot, rel)` is strictly inside `realRoot`; a path that cannot be resolved is outside. */
function isStrictlyInsideByRealpath(realRoot: string, rel: string): boolean {
  try {
    return isInsideReal(realRoot, realpathSync(nodePath.join(realRoot, rel)));
  } catch {
    return false;
  }
}

function isInsideReal(realRoot: string, real: string): boolean {
  const r = nodePath.relative(realRoot, real);
  return r !== '' && r !== '..' && !r.startsWith('..' + nodePath.sep) && !nodePath.isAbsolute(r);
}

/**
 * One containment guard for a run over many paths under the REAL root `realRoot`. `guard(rel)` is true exactly
 * when `realpathSync(join(realRoot, rel))` resolves and lies strictly inside the root; a path that cannot be
 * resolved (missing, dangling link, a file used as a directory) is outside.
 *
 * Each directory prefix is resolved once (`lstat`, and `realpathSync` only for a symbolic link) and cached, the
 * leaf costs one `lstat`, a leaf that is a link is resolved in full. A path that is not a plain normalised
 * relative path (empty, absolute, a backslash, an empty, `.` or `..` segment) takes the `realpathSync` route.
 * The cache is the tree as it was when a directory was first asked about: make one guard per run.
 */
export function createRealRootGuard(realRoot: string): (rel: string) => boolean {
  const realOfDir = new Map<string, string | null>([['', realRoot]]);
  const resolveDir = (relDir: string): string | null => {
    const hit = realOfDir.get(relDir);
    if (hit !== undefined) return hit;
    const i = relDir.lastIndexOf('/');
    const parent = resolveDir(i < 0 ? '' : relDir.slice(0, i));
    let out: string | null = null;
    if (parent !== null) {
      const abs = realRoot + nodePath.sep + relDir;
      try {
        out = lstatSync(abs).isSymbolicLink() ? realpathSync(abs) : parent + nodePath.sep + relDir.slice(i + 1);
      } catch {
        out = null;
      }
    }
    realOfDir.set(relDir, out);
    return out;
  };
  return (rel) => {
    if (rel === '' || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some((s) => s === '' || s === '.' || s === '..')) {
      return isStrictlyInsideByRealpath(realRoot, rel);
    }
    const i = rel.lastIndexOf('/');
    const dir = resolveDir(i < 0 ? '' : rel.slice(0, i));
    if (dir === null) return false;
    const abs = realRoot + nodePath.sep + rel;
    try {
      if (lstatSync(abs).isSymbolicLink()) return isInsideReal(realRoot, realpathSync(abs));
    } catch {
      return false;
    }
    return isInsideReal(realRoot, dir + nodePath.sep + rel.slice(i + 1));
  };
}
