import type { GraphSchemaVersion } from './schema-version.ts';

/**
 * `.sharkcraft/graph/meta.json` shape.
 *
 * `digest` is SHA-256 over the concatenated JSONL files (alphabetical),
 * computed at write time. A stale digest signals a tampered or partial
 * store and must trigger a rebuild rather than silent use.
 */
export interface IGraphManifest {
  schema: GraphSchemaVersion;
  projectRoot: string;
  lastIndexedAt: string;
  /** Wall-clock duration of the last full index, in ms. */
  lastIndexDurationMs: number;
  filesIndexed: number;
  nodesByKind: Readonly<Record<string, number>>;
  edgesByKind: Readonly<Record<string, number>>;
  /** SHA-256 of all JSONL files. */
  digest: string;
  /** Workspace packages discovered at index time. */
  workspacePackages: readonly string[];
  /**
   * Count of strongly-connected components of size ≥ 2 in the
   * `imports-file` subgraph, computed at index time. Optional for
   * forward-compat with manifests written before this field existed
   * (added 2026-05). Roadmap §3.1 promised cycle-aware queries; this
   * is the persisted counter the doctor + dashboard read from.
   */
  cycleCount?: number;
  /** Size of the largest SCC of size ≥ 2 (0 when no cycles). */
  largestCycleSize?: number;
  /** Total file nodes participating in any cycle. */
  filesInCycles?: number;
  /**
   * Loops that exist ONLY via type-only import edges (erased at emit time —
   * cannot deadlock or cause init-order bugs). Tracked separately as a
   * non-blocking bucket so they never inflate `cycleCount`.
   */
  typeOnlyLoopCount?: number;
  /**
   * Number of `imports-file` edges that resolved to the
   * `unresolved:<spec>` sentinel (relative / alias / workspace path
   * the resolver could not match against an on-disk file). Optional
   * for forward-compat. The first ten distinct specifiers are kept
   * in `unresolvedImportSamples` for doctor + dashboard.
   */
  unresolvedImportCount?: number;
  /** Distinct files with at least one unresolved import. */
  filesWithUnresolvedImports?: number;
  /** First N distinct unresolved specifiers (sample for human/agent). */
  unresolvedImportSamples?: readonly string[];
  /**
   * The generation this manifest belongs to (`generations/<id>/`). A load
   * reads every file from that directory and requires this id, so one load is
   * exactly one generation.
   */
  generation?: string;
  /**
   * SHA-256 of the tsconfig path aliases the resolver used (as loaded:
   * `baseUrl` and every alias with its targets, in order). Freshness recomputes
   * it: a different value means the aliases changed and every import may
   * resolve differently, so the index needs a full rebuild.
   */
  tsconfigPathsDigest?: string;
  /**
   * Every relative asset import's file (`./x.json`) with whether it existed
   * when the generation was built. Assets are not graph sources, so freshness
   * re-checks these: one appearing or disappearing changes an import between
   * `asset:` and `unresolved:`.
   */
  assetProbes?: Readonly<Record<string, boolean>>;
}
