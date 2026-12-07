import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSpecIds, readSpecEvents, readSpecJson, readSpecMd, specDir } from '../spec/spec-io.ts';

let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shrk-spec-ids-'));
  mkdirSync(join(root, '.sharkcraft', 'specs', 'ok'), { recursive: true });
  writeFileSync(join(root, '.sharkcraft', 'specs', 'ok', 'spec.md'), '# s\n');
  mkdirSync(join(root, '.sharkcraft', 'outside'), { recursive: true });
  writeFileSync(join(root, '.sharkcraft', 'outside', 'spec.md'), '# other\n');
  writeFileSync(join(root, '.sharkcraft', 'outside', 'spec.json'), '{}');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('spec ids', () => {
  test('specDir throws for an id that is not one directory name', () => {
    for (const id of ['../outside', '..', 'a/b', join(root, '.sharkcraft', 'outside')]) {
      expect(() => specDir(root, id)).toThrow();
    }
    expect(specDir(root, 'ok')).toBe(join(root, '.sharkcraft', 'specs', 'ok'));
  });
  test('the readers refuse such an id and still read a valid one', () => {
    expect(readSpecMd(root, '../outside').ok).toBe(false);
    expect(readSpecJson(root, '../outside').ok).toBe(false);
    expect(readSpecEvents(root, '../outside')).toEqual([]);
    expect(readSpecMd(root, 'ok').ok).toBe(true);
    expect(listSpecIds(root)).toEqual(['ok']);
  });
});
