import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { AppErrorImpl, ERROR_CODES, type AppError } from '@shrkcrft/core';
import type { IEdge } from '../schema/edge.ts';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';
import type { IGraphManifest } from '../schema/manifest.ts';
import type { INode } from '../schema/node.ts';
import { GRAPH_SCHEMA } from '../schema/schema-version.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';
import { GenerationStore, type IGenerationRef, type IGenerationWriter, PublishOutcome } from './generation-store.ts';

const NODES_DIR = 'nodes';
const EDGES_DIR = 'edges';
const META_FILE = 'meta.json';
const FILES_FILE = 'files.json';
const PACKAGE_NODES_FILE = 'package.jsonl';

/**
 * The code-graph store under `<root>/.sharkcraft/graph/`: immutable
 * generations behind sequence-numbered pointers ({@link GenerationStore}).
 * Each generation holds
 *
 *   meta.json            manifest (schema, digest, generation id)
 *   files.json           { path: IFileFingerprint }
 *   nodes/<kind>.jsonl   one row per node, sorted by id
 *   edges/<kind>.jsonl   one row per edge, sorted by id
 *
 * A read pins the current pointer once and loads only from that generation,
 * which is never modified, so a successful load is exactly one generation. A
 * generation pruned during a load is a failed read, retried once with the new
 * pointer. Writers build a generation apart and publish it with an exclusive
 * pointer link (`graph-refresh.ts`).
 */
export class GraphStore {
  public readonly storeDir: string;
  public readonly generations: GenerationStore;

  constructor(private readonly projectRoot: string) {
    this.storeDir = nodePath.join(projectRoot, '.sharkcraft', 'graph');
    this.generations = new GenerationStore(this.storeDir);
  }

  /** The current published generation, or undefined when there is none. */
  current(): IGenerationRef | undefined {
    try {
      return this.generations.current();
    } catch (cause) {
      throw corruptStoreError(this.generations.pointersDir, cause);
    }
  }

  /** True when a published generation exists and its manifest is on disk. */
  exists(): boolean {
    try {
      const ref = this.generations.current();
      return ref !== undefined && existsSync(nodePath.join(ref.dir, META_FILE));
    } catch {
      // A malformed pointer is a store that exists but cannot be read: the
      // loaders turn it into the typed corrupt-store error.
      return true;
    }
  }

  /**
   * The current generation's content digest, without loading it — a cache key
   * for anything derived from the graph. Undefined if absent or unreadable.
   */
  manifestDigest(): string | undefined {
    try {
      const ref = this.generations.current();
      if (!ref) return undefined;
      return this.readManifest(ref).digest;
    } catch {
      return undefined;
    }
  }

  /** Remove the whole store (every generation, pointer and build). */
  clear(): void {
    if (existsSync(this.storeDir)) rmSync(this.storeDir, { recursive: true, force: true });
  }

  /** The manifest of one generation (checked against its id and schema). */
  readManifest(ref: IGenerationRef): IGraphManifest {
    const manifest = readJson<IGraphManifest>(nodePath.join(ref.dir, META_FILE));
    if (manifest.schema !== GRAPH_SCHEMA) {
      throw new Error(
        `code-graph schema mismatch: store=${manifest.schema}, expected=${GRAPH_SCHEMA}. Rebuild with 'shrk graph index'.`,
      );
    }
    if (manifest.generation !== ref.id) {
      throw corruptStoreError(nodePath.join(ref.dir, META_FILE), new Error('generation id mismatch'));
    }
    return manifest;
  }

  /** One generation's file fingerprints (`files.json` only — what freshness needs). */
  readFingerprints(ref: IGenerationRef): Map<string, IFileFingerprint> {
    const raw = readJson<Record<string, IFileFingerprint>>(nodePath.join(ref.dir, FILES_FILE));
    return new Map(Object.entries(raw));
  }

  /** One generation's package nodes (`nodes/package.jsonl` only). */
  readPackageNodes(ref: IGenerationRef): INode[] {
    const p = nodePath.join(ref.dir, NODES_DIR, PACKAGE_NODES_FILE);
    return existsSync(p) ? readJsonl<INode>(p) : [];
  }

  /**
   * Load the current generation into memory. A generation pruned while it is
   * read is retried once with the new pointer; a second failure is the typed
   * corrupt-store error (the caller answers NOT VERIFIED).
   */
  loadSnapshot(): IGraphSnapshot {
    for (let attempt = 0; ; attempt += 1) {
      const ref = this.current();
      if (!ref) {
        throw new Error(`code-graph store not found under ${this.storeDir}. Run 'shrk graph index' to build it.`);
      }
      try {
        return this.loadGeneration(ref);
      } catch (err) {
        if (attempt === 0 && isVanished(err)) continue;
        if (isVanished(err)) {
          throw corruptStoreError(ref.dir, err, undefined, 'the generation was removed while it was read, twice');
        }
        throw err;
      }
    }
  }

  /**
   * Load one published generation. Throws ENOENT when it was pruned meanwhile.
   * `checkpoint` runs before each store file (a deadline check), so a caller
   * can stop between files rather than after the whole load.
   */
  loadGeneration(ref: IGenerationRef, checkpoint?: () => void): IGraphSnapshot {
    checkpoint?.();
    const manifest = this.readManifest(ref);
    const files = this.readFingerprints(ref);
    const nodes = new Map<string, INode>();
    const nodeCounts: Record<string, number> = {};
    for (const fname of readKindFiles(nodePath.join(ref.dir, NODES_DIR), true)) {
      checkpoint?.();
      const rows = readJsonl<INode>(nodePath.join(ref.dir, NODES_DIR, fname));
      nodeCounts[fname.slice(0, -'.jsonl'.length)] = rows.length;
      for (const row of rows) nodes.set(row.id, row);
    }
    const edges = new Map<string, IEdge>();
    const edgeCounts: Record<string, number> = {};
    for (const fname of readKindFiles(nodePath.join(ref.dir, EDGES_DIR), true)) {
      checkpoint?.();
      const rows = readJsonl<IEdge>(nodePath.join(ref.dir, EDGES_DIR, fname));
      edgeCounts[fname.slice(0, -'.jsonl'.length)] = rows.length;
      for (const row of rows) edges.set(row.id, row);
    }
    // A generation removed while it was listed and read yields fewer files or
    // rows than its manifest records: that is a vanished generation, never a
    // smaller graph.
    if (!sameCounts(nodeCounts, manifest.nodesByKind) || !sameCounts(edgeCounts, manifest.edgesByKind)) {
      throw Object.assign(new Error(`code-graph generation ${ref.id} is incomplete (removed while it was read)`), {
        code: 'ENOENT',
      });
    }
    return { manifest, nodes, edges, files, generation: ref };
  }

  /**
   * Recompute the current generation's digest from disk and compare it with
   * its manifest (`shrk graph status`).
   */
  verifyDigest(generation?: IGenerationRef): { ok: boolean; expected: string; actual: string } {
    const ref = generation ?? this.generations.current();
    if (!ref) return { ok: false, expected: '', actual: '' };
    const manifest = readJson<IGraphManifest>(nodePath.join(ref.dir, META_FILE));
    const actual = digestOfDirectory(ref.dir);
    return { ok: actual === manifest.digest, expected: manifest.digest, actual };
  }

  /**
   * Publish a whole snapshot as a new generation (built apart, then linked as
   * the successor of the current pointer; a lost race is retried on the new
   * current pointer). The graph builders go through `refreshGraphIndex`, which
   * also takes the writer lock; this is the direct path for callers that
   * already hold a complete snapshot.
   */
  writeSnapshot(
    nodes: readonly INode[],
    edges: readonly IEdge[],
    files: readonly IFileFingerprint[],
    partial: Omit<IGraphManifest, 'schema' | 'digest' | 'generation'>,
  ): IGraphManifest {
    const writer = this.generations.beginGeneration('writeSnapshot');
    let published = false;
    try {
      const manifest = this.writeGeneration(writer, nodes, edges, files, partial);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const pub = this.generations.publish(writer, this.generations.highestSeq());
        if (pub.outcome === PublishOutcome.Published) {
          published = true;
          this.generations.prune();
          return manifest;
        }
      }
      throw new Error('code-graph snapshot was superseded by other writers five times; nothing was published.');
    } catch (err) {
      // Never undo a publication: only an unpublished build is removed.
      if (!published) this.generations.abandon(writer);
      throw err;
    }
  }

  /**
   * Write a whole generation into a registered writer's build directory
   * (`meta.json` last). Rows are sorted by id in code-unit order, so equal
   * content gives byte-equal files and an equal digest whichever path built it.
   */
  writeGeneration(
    writer: IGenerationWriter,
    nodes: Iterable<INode>,
    edges: Iterable<IEdge>,
    files: Iterable<IFileFingerprint>,
    partial: Omit<IGraphManifest, 'schema' | 'digest' | 'generation'>,
    checkpoint?: () => void,
  ): IGraphManifest {
    const dir = writer.dir;
    mkdirSync(nodePath.join(dir, NODES_DIR), { recursive: true });
    mkdirSync(nodePath.join(dir, EDGES_DIR), { recursive: true });
    const nodesByKind = bucketById(nodes, (n) => n.kind);
    const edgesByKind = bucketById(edges, (e) => e.kind);
    const nodeCounts: Record<string, number> = {};
    const edgeCounts: Record<string, number> = {};
    // Each store file is produced, written and hashed in path order, one at a
    // time, so at most one file body is held in memory.
    const entries: Array<{ rel: string; produce: () => string }> = [];
    for (const [kind, rows] of nodesByKind) {
      nodeCounts[kind] = rows.length;
      entries.push({ rel: `${NODES_DIR}/${kind}.jsonl`, produce: () => jsonl(rows) });
    }
    for (const [kind, rows] of edgesByKind) {
      edgeCounts[kind] = rows.length;
      entries.push({ rel: `${EDGES_DIR}/${kind}.jsonl`, produce: () => jsonl(rows) });
    }
    entries.push({
      rel: FILES_FILE,
      produce: () => {
        const fileList = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return JSON.stringify(Object.fromEntries(fileList.map((f) => [f.path, f])), null, 2);
      },
    });
    entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const hash = createHash('sha256');
    for (const entry of entries) {
      checkpoint?.();
      const body = entry.produce();
      writeFileSync(nodePath.join(dir, entry.rel), body);
      hashEntry(hash, entry.rel, body);
    }
    const manifest: IGraphManifest = {
      schema: GRAPH_SCHEMA,
      digest: hash.digest('hex'),
      ...partial,
      nodesByKind: sortedRecord(nodeCounts),
      edgesByKind: sortedRecord(edgeCounts),
      generation: writer.id,
    };
    writeFileSync(nodePath.join(dir, META_FILE), JSON.stringify(manifest, null, 2));
    return manifest;
  }
}

function bucketById<T extends { id: string }>(list: Iterable<T>, key: (t: T) => string): Map<string, T[]> {
  const byId = new Map<string, T>();
  for (const item of list) byId.set(item.id, item);
  const out = new Map<string, T[]>();
  for (const item of byId.values()) {
    const k = key(item);
    const arr = out.get(k);
    if (arr) arr.push(item);
    else out.set(k, [item]);
  }
  for (const arr of out.values()) arr.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

function jsonl(rows: readonly unknown[]): string {
  if (rows.length === 0) return '';
  const parts: string[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) parts[i] = JSON.stringify(rows[i]);
  return parts.join('\n') + '\n';
}

function readKindFiles(dir: string, required = false): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  } catch (err) {
    // A generation always has nodes/ and edges/: missing means removed.
    if (!required && (err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function sameCounts(loaded: Record<string, number>, recorded: Readonly<Record<string, number>>): boolean {
  const keys = new Set([...Object.keys(loaded), ...Object.keys(recorded)]);
  for (const k of keys) if ((loaded[k] ?? 0) !== (recorded[k] ?? 0)) return false;
  return true;
}

/**
 * Parse a JSONL file. The fast path parses all rows in one call (a JSON string
 * never contains a raw newline, so the rows joined by commas form an array);
 * on failure the rows are parsed one by one to name the bad line in the typed
 * corrupt-store error.
 */
function readJsonl<T>(path: string): T[] {
  const raw = readFileSync(path, 'utf8');
  if (!raw) return [];
  const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  try {
    return JSON.parse(`[${body.replaceAll('\n', ',')}]`) as T[];
  } catch {
    // Fall through to the line-by-line parse for a precise error.
  }
  const out: T[] = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    // A single malformed line (truncated write, hand-edit) surfaces as a typed
    // corrupt-store error citing the file + 1-based line, never a raw parse
    // error, so the caller prints a deterministic "rebuild the index" hint.
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch (cause) {
      throw corruptStoreError(path, cause, i + 1);
    }
  }
  return out;
}

function readJson<T>(path: string): T {
  const raw = readFileSync(path, 'utf8');
  try {
    return JSON.parse(raw) as T;
  } catch (cause) {
    throw corruptStoreError(path, cause);
  }
}

function isVanished(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * `details.kind` marker on the AppError thrown when the store cannot be read
 * (a file fails to parse, or a generation vanished twice while it was read),
 * so callers distinguish "rebuild or retry" from any other IO error WITHOUT
 * message-matching. Module-private — callers use {@link isGraphStoreCorruptError}.
 */
const GRAPH_STORE_CORRUPT_KIND = 'graph-store-corrupt';

/**
 * True when `err` is the typed corrupt-store error. Duck-typed (not
 * `instanceof`) so it stays reliable across two copies of `@shrkcrft/core`.
 */
export function isGraphStoreCorruptError(err: unknown): err is AppError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { details?: Record<string, unknown> }).details?.['kind'] === GRAPH_STORE_CORRUPT_KIND
  );
}

function corruptStoreError(file: string, cause: unknown, line?: number, what?: string): AppError {
  const at = line !== undefined ? `${file} (line ${line})` : file;
  const message =
    what !== undefined
      ? `code-graph store could not be read — ${what} (${at}). Run 'shrk graph index' to rebuild it.`
      : `code-graph store is corrupt — failed to parse ${at}. Run 'shrk graph index' to rebuild it.`;
  return new AppErrorImpl(ERROR_CODES.IO_ERROR, message, {
    cause,
    details: { kind: GRAPH_STORE_CORRUPT_KIND, file, ...(line !== undefined ? { line } : {}) },
    suggestion: "Run 'shrk graph index' to rebuild the code-graph store.",
  });
}

/**
 * SHA-256 over `files.json` and every JSONL file, in path order, each as
 * `<relative path>\0<bytes>\0`. `meta.json` is excluded — it holds the digest.
 * Content-only: equal content gives an equal digest; the generation id tells
 * generations apart.
 */
function digestOf(files: ReadonlyArray<{ rel: string; body: string }>): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) hashEntry(hash, f.rel, f.body);
  return hash.digest('hex');
}

function hashEntry(hash: ReturnType<typeof createHash>, rel: string, body: string): void {
  hash.update(rel);
  hash.update('\0');
  hash.update(body);
  hash.update('\0');
}

function sortedRecord(r: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(r).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

function digestOfDirectory(dir: string): string {
  const files: Array<{ rel: string; body: string }> = [];
  if (existsSync(nodePath.join(dir, FILES_FILE))) {
    files.push({ rel: FILES_FILE, body: readFileSync(nodePath.join(dir, FILES_FILE), 'utf8') });
  }
  for (const sub of [NODES_DIR, EDGES_DIR]) {
    for (const fname of readKindFiles(nodePath.join(dir, sub))) {
      files.push({ rel: `${sub}/${fname}`, body: readFileSync(nodePath.join(dir, sub, fname), 'utf8') });
    }
  }
  return digestOf(files);
}
