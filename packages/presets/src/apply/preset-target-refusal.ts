import { existsSync, realpathSync } from 'node:fs';
import * as nodePath from 'node:path';

/** The config files the loader reads (`sharkcraft.config.*`): only a preset's one synthesized config may carry the name. */
const RESERVED_CONFIG_BASENAME = /^sharkcraft\.config\./i;

/** Real path of the longest existing prefix of `p`, with the missing rest appended. */
function realpathOfExistingPrefix(p: string): string {
  let existing = p;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = nodePath.dirname(existing);
    if (parent === existing) return p;
    rest.unshift(nodePath.basename(existing));
    existing = parent;
  }
  let real = existing;
  try {
    real = realpathSync(existing);
  } catch {
    /* keep as is */
  }
  return nodePath.join(real, ...rest);
}

function inside(root: string, target: string): boolean {
  const rel = nodePath.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
}

/**
 * Why a preset file's target must not be written, or `undefined` when it may.
 * The path is relative to the sharkcraft dir and must stay inside it (decided
 * on the lexical path and on real paths, so a symlink cannot leave it), and
 * only the preset's own synthesized config (`isSynthesizedConfig`) may be named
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
  if (!inside(realpathOfExistingPrefix(root), realpathOfExistingPrefix(target))) {
    return 'the path leaves the sharkcraft directory through a symbolic link';
  }
  if (!isSynthesizedConfig && RESERVED_CONFIG_BASENAME.test(nodePath.basename(target))) {
    return 'sharkcraft.config.* is reserved: a preset cannot write the configuration file';
  }
  return undefined;
}
