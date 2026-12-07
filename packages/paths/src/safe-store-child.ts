import { existsSync, realpathSync } from 'node:fs';
import * as nodePath from 'node:path';

/**
 * `true` when `id` is exactly one path segment: not empty, not `.` or `..`, and
 * without a `/`, a `\` or a NUL.
 */
export function isSafeStoreSegment(id: string): boolean {
  return id.length > 0 && id !== '.' && id !== '..' && !/[\\/\0]/.test(id);
}

/** The real path of the deepest existing ancestor of `p`, with the missing tail appended. */
function realPathOfDeepestExisting(p: string): string {
  const tail: string[] = [];
  let probe = p;
  while (!existsSync(probe)) {
    const parent = nodePath.dirname(probe);
    if (parent === probe) break;
    tail.unshift(nodePath.basename(probe));
    probe = parent;
  }
  return nodePath.join(realpathSync(probe), ...tail);
}

/**
 * `true` when `candidate` lies strictly inside `root`: the lexical path, and the
 * real path of its deepest existing ancestor (so a symlink out of `root` is
 * refused), both stay under `root` with a separator boundary.
 */
export function isConfinedUnder(root: string, candidate: string): boolean {
  const lexRoot = nodePath.resolve(root);
  const lexCandidate = nodePath.resolve(candidate);
  if (!lexCandidate.startsWith(lexRoot + nodePath.sep)) return false;
  try {
    const realRoot = realPathOfDeepestExisting(lexRoot);
    const real = realPathOfDeepestExisting(lexCandidate);
    return real !== realRoot && real.startsWith(realRoot + nodePath.sep);
  } catch {
    return false;
  }
}

/**
 * The path `<root>/<id>` for an id a caller supplied, or `null` when the id is
 * not ONE path segment or when the path leaves `root` (including through a
 * symlink). A store lookup never reads outside its store.
 */
export function safeStoreChild(root: string, id: string): string | null {
  if (!isSafeStoreSegment(id)) return null;
  const child = nodePath.join(root, id);
  return isConfinedUnder(root, child) ? child : null;
}
