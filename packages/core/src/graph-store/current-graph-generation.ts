import { readFileSync, readdirSync } from 'node:fs';
import * as nodePath from 'node:path';

/** One published code-graph generation: its pointer sequence and directory. */
export interface IGraphGenerationPointer {
  seq: number;
  id: string;
  dir: string;
}

/** `<root>/.sharkcraft/graph` — the code-graph store directory. */
export function graphStoreDir(projectRoot: string): string {
  return nodePath.join(projectRoot, '.sharkcraft', 'graph');
}

const POINTER_NAME = /^\d{12}$/;
/** A generation id: letters, digits, `_`, `-`, `.`, never starting with a dot (no `.` / `..`). */
export const GRAPH_GENERATION_ID = /^[A-Za-z0-9_][\w.-]*$/;

/** A pointer's file name: the sequence, zero-padded to 12 digits. */
export function graphPointerName(seq: number): string {
  return String(seq).padStart(12, '0');
}

/** The published sequence numbers under `<storeDir>/pointers`, ascending. */
export function listGraphPointers(storeDir: string): number[] {
  let names: string[];
  try {
    names = readdirSync(nodePath.join(storeDir, 'pointers'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return names
    .filter((n) => POINTER_NAME.test(n))
    .map((n) => Number(n))
    .sort((a, b) => a - b);
}

/**
 * The generation pointer `seq` names, or undefined when the pointer does not
 * exist. Throws on a malformed pointer.
 */
export function readGraphPointer(storeDir: string, seq: number): IGraphGenerationPointer | undefined {
  let raw: string;
  try {
    raw = readFileSync(nodePath.join(storeDir, 'pointers', graphPointerName(seq)), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const parsed = JSON.parse(raw) as { seq?: unknown; generation?: unknown };
  if (parsed.seq !== seq || typeof parsed.generation !== 'string' || !GRAPH_GENERATION_ID.test(parsed.generation)) {
    throw new Error(
      `graph store pointer ${graphPointerName(seq)} is malformed — \`shrk graph index\` publishes a new generation above it`,
    );
  }
  return { seq, id: parsed.generation, dir: nodePath.join(storeDir, 'generations', parsed.generation) };
}

/**
 * THE reader of "which code-graph generation is current": the one the highest
 * pointer names. `@shrkcrft/graph`'s store and the doctor (a layer below it)
 * both read the current generation through this, so they never disagree.
 */
export function readCurrentGraphGeneration(storeDir: string): IGraphGenerationPointer | undefined {
  const seqs = listGraphPointers(storeDir);
  for (let i = seqs.length - 1; i >= 0; i -= 1) {
    const ref = readGraphPointer(storeDir, seqs[i]!);
    if (ref) return ref;
  }
  return undefined;
}
