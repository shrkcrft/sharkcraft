import { type BigIntStats, type Dirent, readdirSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import { checkGraphDeadline, type GraphDeadline } from './graph-deadline.ts';
import { isGraphSourcePath, isGraphWalkSkipped } from './graph-source-path.ts';

/**
 * THE walk over the files the code graph indexes — the full build and the
 * freshness check both list files through it, so "would the index know this
 * file?" has one answer. Directory entries are typed by `readdir`; only source
 * files are stat'ed (with nanosecond times and the inode, for the fingerprint
 * trust rule). A symbolic link is followed, as the index has always done.
 * Returns false when `limit` stopped the walk early.
 */
export function walkGraphSources(
  projectRoot: string,
  options: { extraIgnore?: ReadonlySet<string>; deadline?: GraphDeadline; limit?: number },
  onFile: (abs: string, rel: string, st: BigIntStats) => void,
): boolean {
  const stack: string[] = [projectRoot];
  let count = 0;
  while (stack.length > 0) {
    checkGraphDeadline(options.deadline, 'freshness walk');
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (isGraphWalkSkipped(name, options.extraIgnore)) continue;
      const full = nodePath.join(dir, name);
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      let st: BigIntStats | undefined;
      if (!isDir && !isFile) {
        // A symbolic link (followed) or an entry type readdir could not tell.
        try {
          st = statSync(full, { bigint: true });
        } catch {
          continue;
        }
        isDir = st.isDirectory();
        isFile = st.isFile();
      }
      if (isDir) {
        // A symbolic link to a directory that is its own ancestor would be walked
        // forever (two self-links multiply into phantom files): it is not followed.
        if (!ent.isDirectory() && linksToAncestor(full, dir)) continue;
        stack.push(full);
        continue;
      }
      if (!isFile || !isGraphSourcePath(name)) continue;
      if (st === undefined) {
        try {
          st = statSync(full, { bigint: true });
        } catch {
          continue;
        }
      }
      const rel = nodePath.relative(projectRoot, full).split(nodePath.sep).join('/');
      onFile(full, rel, st);
      count += 1;
      if (options.limit !== undefined && options.limit > 0 && count >= options.limit) return false;
    }
  }
  return true;
}

/** True when the directory the link at `link` points to is `parent` or one of its ancestors (by real path). */
function linksToAncestor(link: string, parent: string): boolean {
  try {
    const target = realpathSync(link);
    const here = realpathSync(parent);
    return here === target || here.startsWith(target.endsWith(nodePath.sep) ? target : target + nodePath.sep);
  } catch {
    return false;
  }
}
