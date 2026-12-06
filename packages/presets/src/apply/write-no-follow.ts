import { closeSync, constants, openSync, writeFileSync } from 'node:fs';

/**
 * Overwrite an existing file without following a symbolic link at the final
 * component (`O_NOFOLLOW`): a file swapped for a link after the write-time check
 * makes the open fail (ELOOP) and nothing is written. Returns false then.
 */
export function writeNoFollow(path: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return false;
    throw e;
  }
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
  return true;
}
