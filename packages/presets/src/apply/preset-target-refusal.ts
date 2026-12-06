import { lstatSync } from 'node:fs';
import * as nodePath from 'node:path';

/** The config files the loader reads (`sharkcraft.config.*`): only a preset's one synthesized config may carry the name. */
const RESERVED_CONFIG_BASENAME = /^sharkcraft\.config\./i;

/** The first component of `target` below `root` that is a symbolic link (dangling or not), if any. */
function firstSymlinkBelow(root: string, target: string): string | undefined {
  let current = root;
  for (const part of nodePath.relative(root, target).split(nodePath.sep)) {
    current = nodePath.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return current;
    } catch {
      return undefined; // this component does not exist yet; nothing below it does either
    }
  }
  return undefined;
}

function inside(root: string, target: string): boolean {
  const rel = nodePath.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
}

/**
 * Why a preset file's target must not be written, or `undefined` when it may.
 * The path is relative to the sharkcraft dir and must stay inside it (decided
 * on the lexical path and on real paths, so a symlink cannot leave it), and
 * only the preset's own synthesized config (`isSynthesizedConfig`, and then only `sharkcraft.config.ts`) may be named
 * `sharkcraft.config.*`: a preset that could write that file would choose what
 * the repository runs.
 */
export function presetTargetRefusal(
  sharkcraftDir: string,
  relPath: string,
  isSynthesizedConfig: boolean,
): string | undefined {
  if (relPath.includes('\0')) return 'the path contains a NUL byte';
  if (nodePath.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('\\')) {
    return 'the path is absolute: a preset file must be inside the sharkcraft directory';
  }
  const target = nodePath.resolve(sharkcraftDir, relPath);
  const root = nodePath.resolve(sharkcraftDir);
  if (!inside(root, target)) return 'the path leaves the sharkcraft directory';
  // lstat, not exists/realpath: a dangling link reads as absent to those. Any link on the way
  // (a directory, or the target itself) is refused, whatever it points at.
  if (firstSymlinkBelow(root, target) !== undefined) {
    return 'the path goes through a symbolic link: a preset file is never written through one';
  }
  // The synthesized config is exempt only at its one place: the sharkcraft directory's own
  // `sharkcraft.config.ts` (a hand-made plan cannot name `sub/sharkcraft.config.ts` as config).
  const isConfigName = nodePath.relative(root, target) === 'sharkcraft.config.ts';
  if (isSynthesizedConfig ? !isConfigName : RESERVED_CONFIG_BASENAME.test(nodePath.basename(target))) {
    return 'sharkcraft.config.* is reserved: a preset cannot write the configuration file';
  }
  return undefined;
}
