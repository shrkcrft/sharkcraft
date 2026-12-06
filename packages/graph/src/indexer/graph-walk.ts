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
  // Real paths of every directory pushed so far: a link into one of them is not followed again.
  const visited = new Set<string>([stack[0]!.real]);
  let count = 0;
  while (stack.length > 0) {
    checkGraphDeadline(options.deadline, 'freshness walk');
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
        // A symbolic link into a directory already walked (by real path) is not followed:
        // links into each other would otherwise multiply into phantom files without end.
        const linked = !ent.isDirectory();
        const real = linked ? realOrNull(full) : nodePath.join(frame.real, name);
        if (real === null) continue;
        if (linked && visited.has(real)) continue;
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
