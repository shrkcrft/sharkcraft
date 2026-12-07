import { existsSync, realpathSync } from 'node:fs';
import * as nodePath from 'node:path';

/**
 * The directory `<root>/<id>` for an id a caller supplied, or `null` when the id
 * is not ONE path segment (empty, `.`, `..`, a `/`, a `\`, a NUL) or when the
 * real path of an existing directory leaves `root` (a symlink out). A session or
 * bundle lookup never reads outside its store.
 */
export function safeStoreChild(root: string, id: string): string | null {
  if (id.length === 0 || id === '.' || id === '..' || /[\\/\0]/.test(id)) return null;
  const dir = nodePath.join(root, id);
  if (!existsSync(dir)) return dir;
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(dir);
    return real === realRoot || !real.startsWith(realRoot + nodePath.sep) ? null : dir;
  } catch {
    return null;
  }
}
