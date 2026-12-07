import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { ccrDir } from '../output/ccr-store-config.ts';

describe('ccrDir (project-root walk-up)', () => {
  test('resolves to the nearest ancestor .sharkcraft from any subdir', () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-ccr-'));
    try {
      mkdirSync(join(root, '.sharkcraft'), { recursive: true });
      mkdirSync(join(root, 'a', 'b'), { recursive: true });
      const expected = join(root, '.sharkcraft', 'ccr');
      // From the root AND from a deep subdir, the CCR cache is the SAME dir —
      // so a marker compressed at the root is recoverable via `expand` from a
      // subdir instead of being a silent miss.
      expect(ccrDir(root)).toBe(expected);
      expect(ccrDir(join(root, 'a', 'b'))).toBe(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the nearest .sharkcraft wins, whatever lies above it', () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-ccr-nested-'));
    try {
      mkdirSync(join(root, '.sharkcraft'), { recursive: true });
      mkdirSync(join(root, 'inner', '.sharkcraft'), { recursive: true });
      mkdirSync(join(root, 'inner', 'deep'), { recursive: true });
      expect(ccrDir(join(root, 'inner', 'deep'))).toBe(join(root, 'inner', '.sharkcraft', 'ccr'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('falls back to cwd when no project root exists', () => {
    // Only the fixture is visible to the walk-up: a `.sharkcraft` above the
    // temporary directory (another process may create one) cannot change the result.
    const root = mkdtempSync(join(tmpdir(), 'shrk-ccr-none-'));
    const real = fs.existsSync;
    const spy = spyOn(fs, 'existsSync').mockImplementation((p) =>
      String(p) === root || String(p).startsWith(root + sep) ? real(p) : false,
    );
    try {
      expect(ccrDir(root)).toBe(join(root, '.sharkcraft', 'ccr'));
    } finally {
      spy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
