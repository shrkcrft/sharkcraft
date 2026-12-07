import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { writeNoFollow } from '../apply/write-no-follow.ts';

/** Security review of WP5a: a preset overwrite never writes through a symbolic link (O_NOFOLLOW). */
const base = mkdtempSync(nodePath.join(tmpdir(), 'shrk-nofollow-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('writeNoFollow', () => {
  test('overwrites a regular file', () => {
    const f = nodePath.join(base, 'f.txt');
    writeFileSync(f, 'old content that is longer');
    expect(writeNoFollow(f, 'new')).toBe(true);
    expect(readFileSync(f, 'utf8')).toBe('new');
  });
  test('refuses a symlink at the final component and leaves its target untouched', () => {
    const outside = nodePath.join(base, 'outside.txt');
    const link = nodePath.join(base, 'link.txt');
    writeFileSync(outside, 'keep');
    symlinkSync(outside, link);
    expect(writeNoFollow(link, 'evil')).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('keep');
  });
});
