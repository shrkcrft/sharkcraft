import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isConfinedUnder, isSafeStoreSegment, safeStoreChild } from '../safe-store-child.ts';

let base = '';
let root = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'shrk-store-child-'));
  root = join(base, 'store');
  mkdirSync(join(root, 'ok'), { recursive: true });
  mkdirSync(join(base, 'outside'), { recursive: true });
  symlinkSync(join(base, 'outside'), join(root, 'link'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('isSafeStoreSegment', () => {
  test('accepts one path segment', () => {
    for (const id of ['a', 'a.b', 'x; y', '20260101T000000Z-s']) expect(isSafeStoreSegment(id)).toBe(true);
  });
  test('refuses empty, dot segments, separators and NUL', () => {
    for (const id of ['', '.', '..', '../x', 'a/b', 'a\\b', 'a\0b', '/etc/passwd', 'C:\\x\\y']) {
      expect(isSafeStoreSegment(id)).toBe(false);
    }
  });
});

describe('isConfinedUnder', () => {
  test('refuses a lexical escape, a sibling that shares the prefix, and a symlink out', () => {
    expect(isConfinedUnder(root, join(root, '..', 'outside'))).toBe(false);
    expect(isConfinedUnder(root, root + '-sibling')).toBe(false);
    expect(isConfinedUnder(root, join(root, 'link'))).toBe(false);
    expect(isConfinedUnder(root, join(root, 'link', 'deeper', 'x'))).toBe(false);
    expect(isConfinedUnder(root, root)).toBe(false);
  });
  test('accepts an existing child and a missing one, also under a missing root', () => {
    expect(isConfinedUnder(root, join(root, 'ok'))).toBe(true);
    expect(isConfinedUnder(root, join(root, 'new', 'x'))).toBe(true);
    expect(isConfinedUnder(join(base, 'absent'), join(base, 'absent', 'x'))).toBe(true);
  });
});

describe('safeStoreChild', () => {
  test('refuses a traversal id, an absolute id and a symlink out; accepts a valid and a new id', () => {
    for (const id of ['../outside', join(base, 'outside'), '..', 'link', 'a/b']) expect(safeStoreChild(root, id)).toBeNull();
    expect(safeStoreChild(root, 'ok')).toBe(join(root, 'ok'));
    expect(safeStoreChild(root, 'fresh')).toBe(join(root, 'fresh'));
  });
});
