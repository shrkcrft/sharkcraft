import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ccrDir } from '../output/ccr-store-config.ts';

/** The nearest `.sharkcraft` above `dir` (not at it), or undefined. */
function ancestorMarker(dir: string): string | undefined {
  for (let d = dirname(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.sharkcraft'))) return join(d, '.sharkcraft');
    if (dirname(d) === d) return undefined;
  }
}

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
    // The fallback is only observable when nothing above the fixture holds a
    // `.sharkcraft`. The suite's preload checks that once at start; a marker
    // another process creates above the temporary directory later is an
    // environmental fault, so it is named here (checked before and after the
    // call, to cover the call itself) instead of surfacing as a wrong path.
    const root = mkdtempSync(join(tmpdir(), 'shrk-ccr-none-'));
    try {
      const before = ancestorMarker(root);
      const got = ccrDir(root);
      const after = ancestorMarker(root);
      const marker = before ?? after;
      if (marker !== undefined) {
        throw new Error(
          `environmental: ${marker} exists above the fixture ${root}, so a project-root walk-up cannot fall back to cwd; ` +
            'remove that directory (another process created it) and re-run',
        );
      }
      expect(got).toBe(join(root, '.sharkcraft', 'ccr'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
