import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import {
  GRAPH_CROSSOVER_DELETION_WEIGHT,
  GraphIndexState,
  GraphRefreshMode,
  refreshGraphIndex,
} from '../indexer/graph-refresh.ts';

/**
 * The crossover between the incremental refresh and the full build weights each
 * deleted file 1.5; `crossoverFiles` is a threshold in those weighted units.
 */

const FILES = 12;
const THRESHOLD = 6;

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-crossover-'));
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
  };
  for (let i = 0; i < FILES; i++) all[`src/f${i}.ts`] = `export const v${i} = ${i};\n`;
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  buildFullIndex({ projectRoot: root });
  return root;
}

const modify = (root: string, i: number): void => writeFileSync(join(root, `src/f${i}.ts`), `export const v${i} = ${i}00000;\n`);
const remove = (root: string, i: number): void => rmSync(join(root, `src/f${i}.ts`));

function run(root: string, explicit?: { changed: string[]; deleted: string[] }): GraphIndexState {
  return refreshGraphIndex({
    projectRoot: root,
    mode: GraphRefreshMode.Changed,
    command: 'test',
    crossoverFiles: THRESHOLD,
    ...(explicit ? { explicit } : {}),
  }).state;
}

/** Apply `mods` modifications and `dels` deletions (distinct files) and report which path ran. */
function drift(mods: number, dels: number, explicit = false): GraphIndexState {
  const root = project();
  try {
    const changed: string[] = [];
    const deleted: string[] = [];
    for (let i = 0; i < mods; i++) {
      modify(root, i);
      changed.push(`src/f${i}.ts`);
    }
    for (let i = 0; i < dels; i++) {
      remove(root, FILES - 1 - i);
      deleted.push(`src/f${FILES - 1 - i}.ts`);
    }
    return run(root, explicit ? { changed, deleted } : undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('crossover deletion weight', () => {
  test('the weight is 1.5', () => {
    expect(GRAPH_CROSSOVER_DELETION_WEIGHT).toBe(1.5);
  });

  test('modification-only drift switches to the full build above the threshold', () => {
    expect(drift(6, 0)).toBe(GraphIndexState.Refreshed);
    expect(drift(7, 0)).toBe(GraphIndexState.Rebuilt);
  });

  test('deletion-only drift switches at 1.5x fewer files', () => {
    expect(drift(0, 4)).toBe(GraphIndexState.Refreshed); // 4 x 1.5 = 6, not above 6
    expect(drift(0, 5)).toBe(GraphIndexState.Rebuilt); // 7.5 > 6 (5 plain files would not switch)
  });

  test('a mixed drift at the boundary: at the threshold stays incremental, just above takes the full build', () => {
    expect(drift(3, 2)).toBe(GraphIndexState.Refreshed); // 3 + 3 = 6
    expect(drift(4, 2)).toBe(GraphIndexState.Rebuilt); // 4 + 3 = 7
  });

  test('the explicit form weights deletions the same way', () => {
    expect(drift(0, 4, true)).toBe(GraphIndexState.Refreshed);
    expect(drift(0, 5, true)).toBe(GraphIndexState.Rebuilt);
    expect(drift(3, 2, true)).toBe(GraphIndexState.Refreshed);
    expect(drift(4, 2, true)).toBe(GraphIndexState.Rebuilt);
  });
});
