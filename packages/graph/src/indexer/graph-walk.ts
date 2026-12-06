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
  // Each frame carries the real path of its directory.
  const stack: IWalkFrame[] = [{ dir: projectRoot, real: realOrSelf(projectRoot) }];
  // Real paths of every directory walked so far: a directory is walked once.
  const visited = new Set<string>([stack[0]!.real]);
  // Symbolic links to directories wait until the real tree is walked, so a directory
  // that has a real path in the tree is listed under it, and a link adds only what the
  // real tree does not reach (links into each other cannot multiply into phantom files).
  const pendingLinks: IWalkFrame[] = [];
  let count = 0;
  while (stack.length > 0 || pendingLinks.length > 0) {
    checkGraphDeadline(options.deadline, 'freshness walk');
    if (stack.length === 0) {
      const link = pendingLinks.shift()!;
      if (visited.has(link.real)) continue;
      visited.add(link.real);
      stack.push(link);
      continue;
    }
    const frame = stack.pop()!;
    const dir = frame.dir;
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
        const linked = !ent.isDirectory();
        const real = linked ? realOrNull(full) : nodePath.join(frame.real, name);
        if (real === null) continue;
        if (linked) {
          pendingLinks.push({ dir: full, real });
          continue;
        }
        if (visited.has(real)) continue;
        visited.add(real);
        stack.push({ dir: full, real });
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

interface IWalkFrame {
  readonly dir: string;
  readonly real: string;
}

function realOrSelf(p: string): string {
  return realOrNull(p) ?? p;
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}
