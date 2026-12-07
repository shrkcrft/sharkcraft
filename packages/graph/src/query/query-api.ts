import { statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IPublicExportSurface } from '@shrkcrft/core';
import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';
import type { INode } from '../schema/node.ts';
import { NodeKind } from '../schema/node-kind.ts';
import { GraphStore } from '../store/graph-store.ts';
import type { IGenerationRef } from '../store/generation-store.ts';
import type { IReverseClosure, IReverseClosureEntry } from './reverse-closure-model.ts';
import { isFingerprintStatTrusted, sha1OfFile } from '../store/file-fingerprint.ts';
import { isContainedRelPath } from '../indexer/graph-source-path.ts';
import { findFileCycles, type IFileCycle, type IFindFileCyclesOptions } from './cycle-detection.ts';
import { buildReExportIndex } from '../indexer/re-export-index.ts';
import type { IReExportIndex } from '../indexer/re-export-index-model.ts';
import { createModuleExportWalker, enumeratePublicSurface } from './enumerate-public-surface.ts';
import type { IModuleExportWalk } from './module-export-walk.ts';

/** Read the representative source line stored on a reference/call edge. */
function edgeLine(e: IEdge): number | undefined {
  const v = e.data?.['line'];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface IGraphStatus {
  exists: boolean;
  state: 'fresh' | 'stale' | 'missing' | 'corrupt';
  fileCount: number;
  nodeCount: number;
  edgeCount: number;
  lastIndexedAt?: string;
  digestOk?: boolean;
}

export interface IGraphNeighbours {
  node: INode;
  /** Outgoing edges (this → other). */
  out: readonly { edge: IEdge; target: INode | { id: string; resolved: false } }[];
  /** Incoming edges (other → this). */
  in: readonly { edge: IEdge; source: INode | { id: string; resolved: false } }[];
}

export interface IFindSymbolOptions {
  /** Filter by symbol package. */
  package?: string;
  /** Hard cap on returned matches. Default 50. */
  limit?: number;
  /** Exact match required (no case-insensitive / prefix matching). */
  exact?: boolean;
}

export interface IStaleResultFiles {
  /** Result files whose on-disk content changed since indexing (line numbers / membership may be stale). */
  modified: readonly string[];
  /** Result files that no longer exist on disk (should be dropped from results). */
  deleted: readonly string[];
}

export interface ICallSite {
  /** The file node that calls / references the symbol. */
  node: INode;
  /**
   * Representative source line of the use. The indexer de-dupes reference
   * edges by (target, kind), so this is the FIRST recorded call/reference
   * site in that file — enough for an agent to jump straight to, not an
   * exhaustive list of every occurrence.
   */
  line?: number;
}

/** A single hop along a directed code path: `from` uses `to` via `kind`. */
export interface IGraphPathHop {
  from: INode;
  to: INode;
  kind: EdgeKind;
  /** Representative source line of the use (call/reference edges carry one). */
  line?: number;
}

/** Result of a directed reachability query between two code nodes. */
export interface IGraphPath {
  /** True when a directed `from → … → to` path exists within the depth cap. */
  found: boolean;
  from?: INode;
  to?: INode;
  /** The shortest path, hop by hop. Empty when `from === to` or not found. */
  hops: readonly IGraphPathHop[];
  /** Nodes visited before answering — context for a "no path" result. */
  explored: number;
  /** Why the query could not run / find a path (endpoint missing, depth cap). */
  reason?: string;
}

/** A load-bearing node and how many distinct files depend on it. */
/**
 * How one file reaches an imported module.
 *
 * Kept as a tagged edge rather than a flat node list because the three kinds
 * answer different questions about a doomed module: a plain value import breaks
 * loudly at runtime, a type-only import breaks only the build (and is invisible
 * to any call-site query), and a re-export means the module is still surfaced
 * publicly somewhere else — the one answer that makes a deletion unsafe.
 */
export interface IImporterEdge {
  /** The importing FILE node. */
  readonly node: INode;
  /** `reexport` wins over `import` when a file does both. */
  readonly kind: 'import' | 'reexport';
  /** The whole import was `import type` — erased at emit time. */
  readonly typeOnly: boolean;
}

export interface IGraphHub {
  node: INode;
  /** Distinct dependents: referencing files for a symbol, importers for a file. */
  inDegree: number;
}

/** The most-depended-on code in the snapshot — what to change carefully. */
export interface IGraphHubs {
  /** Most-referenced symbols (functions / classes / types). */
  symbols: readonly IGraphHub[];
  /** Most-imported files. */
  files: readonly IGraphHub[];
}

/**
 * Forward "code uses code" edge kinds traversed by {@link GraphQueryApi.pathBetween}.
 * Structural source-level dependencies only — package-aggregate edges
 * (`belongs-to-package` / `package-depends-on`) and asset-bridge edges
 * (rules / framework) are deliberately excluded so a path is always a real
 * import/call/reference/heritage chain, not a routing through a package node.
 */
/**
 * Internal scan bound for honest match COUNTS in {@link GraphQueryApi.searchNodes}
 * — large enough that `total` is accurate for any realistic repo, bounded so a
 * pathological query can't walk forever.
 */
const SEARCH_TOTAL_SCAN_CAP = 100_000;

const CODE_PATH_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  EdgeKind.ImportsFile,
  EdgeKind.CallsSymbol,
  EdgeKind.ReferencesSymbol,
  EdgeKind.DeclaresSymbol,
  EdgeKind.ReExportsSymbol,
  EdgeKind.ExtendsSymbol,
  EdgeKind.ImplementsSymbol,
]);

/**
 * Read-only query layer over an in-memory graph snapshot.
 *
 * The CLI/MCP layer constructs one instance per request from a freshly
 * loaded snapshot. The query API never writes; only the indexer does.
 */
export class GraphQueryApi {
  private readonly fileByPath: ReadonlyMap<string, INode>;
  private readonly symbolByName: ReadonlyMap<string, readonly INode[]>;
  private readonly outByFrom: ReadonlyMap<string, readonly IEdge[]>;
  private readonly inByTo: ReadonlyMap<string, readonly IEdge[]>;
  /** Built on first use — most queries never need the barrel chains. */
  private reExportIndexMemo: IReExportIndex | undefined;
  private publicSurfaceMemo: IPublicExportSurface | undefined;
  private moduleWalkerMemo: ((file: string) => IModuleExportWalk) | undefined;

  constructor(private readonly snap: IGraphSnapshot) {
    const fileByPath = new Map<string, INode>();
    const symbolByName = new Map<string, INode[]>();
    for (const n of snap.nodes.values()) {
      if (n.kind === NodeKind.File && n.path) {
        fileByPath.set(n.path, n);
      } else if (n.kind === NodeKind.Symbol) {
        const arr = symbolByName.get(n.label);
        if (arr) arr.push(n);
        else symbolByName.set(n.label, [n]);
      }
    }
    const outByFrom = new Map<string, IEdge[]>();
    const inByTo = new Map<string, IEdge[]>();
    for (const e of snap.edges.values()) {
      const ofrom = outByFrom.get(e.from);
      if (ofrom) ofrom.push(e);
      else outByFrom.set(e.from, [e]);
      const ito = inByTo.get(e.to);
      if (ito) ito.push(e);
      else inByTo.set(e.to, [e]);
    }
    this.fileByPath = fileByPath;
    this.symbolByName = symbolByName;
    this.outByFrom = outByFrom;
    this.inByTo = inByTo;
  }

  /** The snapshot this API answers from (read-only), e.g. to build a joined view over the same generation. */
  snapshot(): IGraphSnapshot {
    return this.snap;
  }

  /**
   * Load a snapshot from disk and construct the query API. Propagates the typed
   * corrupt-store error from {@link GraphStore.loadSnapshot} (one bad JSONL line
   * → a typed AppError, not a raw `JSON Parse error`) so callers can turn it into
   * a clean "rebuild the index" hint instead of crashing.
   */
  static fromStore(projectRoot: string): GraphQueryApi {
    const store = new GraphStore(projectRoot);
    return new GraphQueryApi(store.loadSnapshot());
  }

  /**
   * The query API over one pinned generation — the one a freshness check
   * measured (`detectGraphFreshness(...).generation`), so the verdict and the
   * analysis describe the same generation. Without a generation: the current one.
   */
  static fromGeneration(projectRoot: string, generation: IGenerationRef | undefined): GraphQueryApi {
    const store = new GraphStore(projectRoot);
    return new GraphQueryApi(generation ? store.loadGeneration(generation) : store.loadSnapshot());
  }

  /**
   * Search the graph by path / symbol name / package name, returning the
   * display-capped page AND the TRUE pre-slice match count so a caller can emit
   * an honest `total` + `truncated` flag (the old per-surface code reported the
   * post-cap length as the total, so 285 matches showed as `total: 20`). The
   * single source of truth shared by the CLI `graph search` and the MCP
   * `get_graph_search` tool, so the two never drift.
   *
   * `exact` suppresses the fuzzy file-substring fallback and forces exact symbol
   * lookup (default fuzzy). The full match set is counted with a generous
   * internal scan bound so `total` stays accurate for any realistic repo.
   */
  searchNodes(
    query: string,
    opts: { kind?: 'file' | 'symbol' | 'package'; limit?: number; exact?: boolean } = {},
  ): { matches: INode[]; total: number } {
    const { kind, exact = false } = opts;
    const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : 20;
    const all: INode[] = [];
    const seen = new Set<string>();
    const push = (n: INode): void => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      all.push(n);
    };
    if (!kind || kind === 'file') {
      const f = this.findFile(query);
      if (f) push(f);
      // Fuzzy fallback: substring match on path/basename so a bare `Foo` finds
      // `packages/x/Foo.ts` without the full path. Suppressed by `exact`.
      if (!exact) {
        const q = query.toLowerCase();
        for (const node of this.allFiles()) {
          const p = node.path?.toLowerCase() ?? '';
          const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
          if (base.includes(q) || p.includes(q)) push(node);
        }
      }
    }
    if (!kind || kind === 'symbol') {
      // Count-honest: collect ALL matches (large internal cap) so `total` is the
      // true match count, then slice for display below.
      for (const s of this.findSymbol(query, { exact, limit: SEARCH_TOTAL_SCAN_CAP })) push(s);
    }
    if (!kind || kind === 'package') {
      const pkg = this.snap.nodes.get(`package:${query}`);
      if (pkg && pkg.kind === NodeKind.Package) push(pkg);
    }
    return { matches: all.slice(0, limit), total: all.length };
  }

  status(): IGraphStatus {
    const m = this.snap.manifest;
    return {
      exists: true,
      state: 'fresh',
      fileCount: m.filesIndexed,
      nodeCount: this.snap.nodes.size,
      edgeCount: this.snap.edges.size,
      lastIndexedAt: m.lastIndexedAt,
    };
  }

  findFile(path: string): INode | undefined {
    return this.fileByPath.get(path);
  }

  /** Iterate every file node in the snapshot. Cheap; in-memory walk. */
  *allFiles(): IterableIterator<INode> {
    for (const n of this.fileByPath.values()) yield n;
  }

  /**
   * Files that have at least one `unresolved:<spec>` import edge.
   * Useful for `shrk graph search --kind file --has-unresolved-imports`.
   * Iterates outgoing edges per file; cheap in-memory walk.
   */
  filesWithUnresolvedImports(): readonly INode[] {
    const out: INode[] = [];
    for (const node of this.fileByPath.values()) {
      const edges = this.outByFrom.get(node.id) ?? [];
      for (const e of edges) {
        if (e.kind !== EdgeKind.ImportsFile) continue;
        if (!e.to.startsWith('unresolved:')) continue;
        out.push(node);
        break;
      }
    }
    return out;
  }

  /** Iterate every package node in the snapshot. */
  *allPackages(): IterableIterator<INode> {
    for (const n of this.snap.nodes.values()) {
      if (n.kind === NodeKind.Package) yield n;
    }
  }

  findSymbol(name: string, opts: IFindSymbolOptions = {}): readonly INode[] {
    const limit = opts.limit ?? 50;
    if (opts.exact !== false) {
      const exact = this.symbolByName.get(name) ?? [];
      return filterByPackage(exact, opts.package).slice(0, limit);
    }
    const lower = name.toLowerCase();
    const out: INode[] = [];
    for (const [k, list] of this.symbolByName) {
      if (!k.toLowerCase().includes(lower)) continue;
      for (const n of list) out.push(n);
      if (out.length >= limit * 2) break;
    }
    return filterByPackage(out, opts.package).slice(0, limit);
  }

  /**
   * Files with an import edge into `nodeId`, each tagged by EDGE KIND.
   *
   * `importersOf` answers "who imports this" with a bare node list, which is
   * enough for a blast radius but not for the question a module RELOCATION
   * asks: is this module safe to move, or does something surface it publicly?
   * A re-export is the decisive case — it keeps the module reachable under
   * another path — and a type-only import is the case a symbol-level `callers`
   * query cannot see at all, because it produces no call site.
   *
   * De-duped per importing file, most-specific kind winning: a file that both
   * imports and re-exports the target is reported once, as a re-export.
   */
  importerEdgesOf(nodeId: string): readonly IImporterEdge[] {
    // Match on the SPECIFIER, not on the re-exported symbol.
    //
    // A resolved `ReExportsSymbol` edge points at the symbol it surfaces, so
    // keying off the target's symbols finds named re-exports and silently
    // misses `export * from './x'` — a barrel, i.e. the single most common way
    // a module stays publicly reachable, and therefore the one case a deletion
    // check must not miss. Both edge kinds carry the raw import `specifier`, and
    // an importer re-exports the target exactly when one of its own re-export
    // specifiers is the one that resolved to the target file.
    const byFile = new Map<string, IImporterEdge>();
    for (const e of this.inByTo.get(nodeId) ?? []) {
      if (e.kind !== EdgeKind.ImportsFile) continue;
      const node = this.snap.nodes.get(e.from);
      if (!node) continue;
      const specifier = e.data?.['specifier'];
      const reExports =
        typeof specifier === 'string' && this.reExportsSpecifier(e.from, specifier);
      byFile.set(e.from, {
        node,
        kind: reExports ? 'reexport' : 'import',
        typeOnly: e.data?.['typeOnly'] === true,
      });
    }
    // A re-export whose file edge was deduped away still surfaces the module.
    for (const symbol of this.symbolsIn(nodeId)) {
      for (const e of this.inByTo.get(symbol.id) ?? []) {
        if (e.kind !== EdgeKind.ReExportsSymbol) continue;
        const existing = byFile.get(e.from);
        if (existing) {
          if (existing.kind !== 'reexport') byFile.set(e.from, { ...existing, kind: 'reexport' });
          continue;
        }
        const node = this.snap.nodes.get(e.from);
        if (node) byFile.set(e.from, { node, kind: 'reexport', typeOnly: false });
      }
    }
    return [...byFile.values()].sort((a, b) =>
      (a.node.path ?? a.node.id).localeCompare(b.node.path ?? b.node.id),
    );
  }

  /**
   * The file a bare module SPECIFIER resolves to, as the indexer resolved it.
   *
   * Asking the graph rather than re-deriving `exports`/`main`/tsconfig `paths`
   * here is the whole point: the indexer already applied the same resolution
   * the compiler does, including path aliases and `.js`-suffixed ESM
   * specifiers. Re-deriving it would be a second resolver that agrees only by
   * coincidence — and disagrees exactly on the aliased edges this query exists
   * to find.
   *
   * The most-resolved target wins, so one consumer's deep import cannot
   * outvote the package entry every other consumer reached.
   */
  fileForSpecifier(specifier: string): INode | undefined {
    const votes = new Map<string, number>();
    for (const e of this.snap.edges.values()) {
      if (e.kind !== EdgeKind.ImportsFile) continue;
      if (e.data?.['specifier'] !== specifier) continue;
      if (!e.to.startsWith('file:')) continue;
      votes.set(e.to, (votes.get(e.to) ?? 0) + 1);
    }
    let bestId: string | undefined;
    let best = 0;
    for (const [id, n] of votes) {
      if (n > best || (n === best && bestId !== undefined && id < bestId)) {
        bestId = id;
        best = n;
      }
    }
    return bestId ? this.snap.nodes.get(bestId) : undefined;
  }

  /** Does `fileNodeId` carry a re-export edge for this import specifier? */
  private reExportsSpecifier(fileNodeId: string, specifier: string): boolean {
    for (const e of this.outByFrom.get(fileNodeId) ?? []) {
      if (e.kind !== EdgeKind.ReExportsSymbol) continue;
      if (e.data?.['specifier'] === specifier) return true;
    }
    return false;
  }

  /** Files that import `nodeId` (directly). */
  importersOf(nodeId: string): readonly INode[] {
    const edges = this.inByTo.get(nodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.ImportsFile) continue;
      const n = this.snap.nodes.get(e.from);
      if (n) out.push(n);
    }
    return out;
  }

  /** Files imported by `nodeId` (directly). Resolves only File-kind targets. */
  importsFrom(nodeId: string): readonly INode[] {
    const edges = this.outByFrom.get(nodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.ImportsFile) continue;
      const n = this.snap.nodes.get(e.to);
      if (n) out.push(n);
    }
    return out;
  }

  /** Symbols declared by a given file. */
  symbolsIn(fileNodeId: string): readonly INode[] {
    const edges = this.outByFrom.get(fileNodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.DeclaresSymbol) continue;
      const n = this.snap.nodes.get(e.to);
      if (n) out.push(n);
    }
    return out;
  }

  /** Files that *call* the given symbol (Wave 3 — file-level precision). */
  callersOf(symbolNodeId: string): readonly INode[] {
    const edges = this.inByTo.get(symbolNodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.CallsSymbol) continue;
      const n = this.snap.nodes.get(e.from);
      if (n) out.push(n);
    }
    return out;
  }

  /** Files that *reference* the given symbol (any use, including calls). */
  referencesOf(symbolNodeId: string): readonly INode[] {
    const edges = this.inByTo.get(symbolNodeId) ?? [];
    const out: INode[] = [];
    const seen = new Set<string>();
    for (const e of edges) {
      if (e.kind !== EdgeKind.ReferencesSymbol && e.kind !== EdgeKind.CallsSymbol) continue;
      if (seen.has(e.from)) continue;
      seen.add(e.from);
      const n = this.snap.nodes.get(e.from);
      if (n) out.push(n);
    }
    return out;
  }

  /**
   * Symbols that EXTEND or IMPLEMENT the given symbol — the precise "who
   * implements this interface / who subclasses this" answer that a generic
   * reference cannot give (a reference might be a call, a type annotation, or
   * a heritage clause; these are typed `extends-symbol`/`implements-symbol`
   * edges only). Returns the subtype symbol nodes.
   */
  subtypesOf(symbolNodeId: string): readonly INode[] {
    const edges = this.inByTo.get(symbolNodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.ExtendsSymbol && e.kind !== EdgeKind.ImplementsSymbol) continue;
      const n = this.snap.nodes.get(e.from);
      if (n) out.push(n);
    }
    return out;
  }

  /** Symbols the given symbol EXTENDS or IMPLEMENTS (its supertypes). */
  supertypesOf(symbolNodeId: string): readonly INode[] {
    const edges = this.outByFrom.get(symbolNodeId) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.ExtendsSymbol && e.kind !== EdgeKind.ImplementsSymbol) continue;
      const n = this.snap.nodes.get(e.to);
      if (n) out.push(n);
    }
    return out;
  }

  /**
   * Like {@link callersOf}, but keeps the call-site line carried on each
   * edge so a caller can render `path:line` (jump-straight-to-source)
   * instead of just the file path — the difference between "grep, then grep
   * again inside each file" and a direct hit.
   */
  callerSitesOf(symbolNodeId: string): readonly ICallSite[] {
    const edges = this.inByTo.get(symbolNodeId) ?? [];
    const out: ICallSite[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.CallsSymbol) continue;
      const n = this.snap.nodes.get(e.from);
      if (n) out.push({ node: n, line: edgeLine(e) });
    }
    return out;
  }

  /** Like {@link referencesOf}, but keeps the representative use-site line. */
  referenceSitesOf(symbolNodeId: string): readonly ICallSite[] {
    const edges = this.inByTo.get(symbolNodeId) ?? [];
    const out: ICallSite[] = [];
    const seen = new Set<string>();
    for (const e of edges) {
      if (e.kind !== EdgeKind.ReferencesSymbol && e.kind !== EdgeKind.CallsSymbol) continue;
      if (seen.has(e.from)) continue;
      seen.add(e.from);
      const n = this.snap.nodes.get(e.from);
      if (n) out.push({ node: n, line: edgeLine(e) });
    }
    return out;
  }

  /**
   * Targeted, cheap staleness check over a handful of RESULT file paths (the
   * declaring file + caller/dependent files of a query) — NOT a full tree
   * walk. For each project-relative path that the index knows about: stat it
   * (mtime+size gate, sha1 only on mismatch) and classify as `modified`
   * (content changed → results may be wrong: stale lines / a removed caller
   * still listed) or `deleted` (gone from disk → drop it). Lets a query flag
   * or prune a silently-stale answer for a file the agent just edited without
   * paying for a whole-repo freshness walk. `cwd` is passed explicitly: the
   * snapshot's index-time absolute root is wrong if the repo moved.
   */
  staleFilesAmong(cwd: string, paths: readonly string[]): IStaleResultFiles {
    const modified: string[] = [];
    const deleted: string[] = [];
    const seen = new Set<string>();
    for (const rel of paths) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const fp = this.snap.files.get(rel);
      if (!fp) continue; // not an indexed file — nothing to compare against
      if (!isContainedRelPath(rel)) continue; // a store-supplied path outside the project is never read
      const abs = nodePath.isAbsolute(rel) ? rel : nodePath.join(cwd, rel);
      let st;
      try {
        st = statSync(abs, { bigint: true });
      } catch {
        deleted.push(rel);
        continue;
      }
      if (!st.isFile()) {
        deleted.push(rel);
        continue;
      }
      // THE fingerprint trust rule; anything else is decided by content.
      if (isFingerprintStatTrusted(st, fp, Date.parse(this.snap.manifest.lastIndexedAt) || undefined)) continue;
      if (sha1OfFile(abs) !== fp.sha1) modified.push(rel);
    }
    modified.sort((a, b) => a.localeCompare(b));
    deleted.sort((a, b) => a.localeCompare(b));
    return { modified, deleted };
  }

  /** Packages that this package depends on (PackageDependsOn). */
  packageDeps(packageName: string): readonly INode[] {
    const edges = this.outByFrom.get(`package:${packageName}`) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.PackageDependsOn) continue;
      const n = this.snap.nodes.get(e.to);
      if (n) out.push(n);
    }
    return out;
  }

  /** Packages that depend on this package (reverse PackageDependsOn). */
  packageDependents(packageName: string): readonly INode[] {
    const edges = this.inByTo.get(`package:${packageName}`) ?? [];
    const out: INode[] = [];
    for (const e of edges) {
      if (e.kind !== EdgeKind.PackageDependsOn) continue;
      const n = this.snap.nodes.get(e.from);
      if (n) out.push(n);
    }
    return out;
  }

  /**
   * Every import cycle in the snapshot (SCC ≥ 2). Recomputes from the
   * in-memory snapshot — file paths are filled in from the snapshot's
   * file nodes. Sorted by size descending then id ascending so callers
   * get a stable "worst first" ordering. Roadmap §3.1 long-promised
   * this method on the query API; backed by `findFileCycles` so the
   * indexer's manifest counts stay consistent with what callers see.
   */
  cycles(options: IFindFileCyclesOptions = {}): readonly IFileCycle[] {
    const pathById = new Map<string, string>();
    for (const [id, n] of this.snap.nodes) {
      if (n.kind === NodeKind.File && n.path) pathById.set(id, n.path);
    }
    return findFileCycles(
      [...this.snap.nodes.values()],
      [...this.snap.edges.values()],
      pathById,
      options,
    );
  }

  /** 1-hop neighbours of a node, both in + out. */
  neighbours(nodeId: string): IGraphNeighbours | undefined {
    const node = this.snap.nodes.get(nodeId);
    if (!node) return undefined;
    const outEdges = this.outByFrom.get(nodeId) ?? [];
    const inEdges = this.inByTo.get(nodeId) ?? [];
    return {
      node,
      out: outEdges.map((edge) => {
        const target = this.snap.nodes.get(edge.to);
        return { edge, target: target ?? { id: edge.to, resolved: false } };
      }),
      in: inEdges.map((edge) => {
        const source = this.snap.nodes.get(edge.from);
        return { edge, source: source ?? { id: edge.from, resolved: false } };
      }),
    };
  }

  /**
   * Shortest directed code path from `fromId` to `toId` over the
   * "code uses code" edges (imports / calls / references / declares /
   * re-exports / extends / implements). Answers "is A actually wired to B?"
   * deterministically: a found path lists every hop with its edge kind (and
   * call-site line where the edge carries one) so a caller sees HOW they are
   * wired — a chain of `imports-file` hops reads very differently from a
   * `calls-symbol` one. Breadth-first, so the returned path is minimal-hop;
   * `explored` reports how many nodes were visited so a "no path" answer is
   * honestly bounded rather than read as "definitely unrelated".
   */
  pathBetween(fromId: string, toId: string, opts: { maxDepth?: number } = {}): IGraphPath {
    const maxDepth = opts.maxDepth && opts.maxDepth > 0 ? opts.maxDepth : 16;
    const from = this.snap.nodes.get(fromId);
    const to = this.snap.nodes.get(toId);
    if (!from || !to) {
      return {
        found: false,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        hops: [],
        explored: 0,
        reason: !from && !to
          ? 'neither endpoint is in the graph'
          : !from
            ? 'source node is not in the graph'
            : 'target node is not in the graph',
      };
    }
    if (fromId === toId) return { found: true, from, to, hops: [], explored: 1 };
    // BFS. `parent` maps a discovered node id to the edge that first reached it.
    const parent = new Map<string, IEdge>();
    const depth = new Map<string, number>([[fromId, 0]]);
    const queue: string[] = [fromId];
    let head = 0;
    let explored = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      explored++;
      const d = depth.get(cur)!;
      if (d >= maxDepth) continue;
      for (const e of this.outByFrom.get(cur) ?? []) {
        if (!CODE_PATH_EDGE_KINDS.has(e.kind)) continue;
        if (e.to === cur || e.to === fromId || parent.has(e.to)) continue;
        parent.set(e.to, e);
        depth.set(e.to, d + 1);
        if (e.to === toId) {
          return { found: true, from, to, hops: this.reconstructPath(parent, fromId, toId), explored };
        }
        queue.push(e.to);
      }
    }
    return { found: false, from, to, hops: [], explored, reason: `no code path within ${maxDepth} hops` };
  }

  /** Walk the BFS `parent` map back from `toId` to `fromId` into ordered hops. */
  private reconstructPath(parent: ReadonlyMap<string, IEdge>, fromId: string, toId: string): IGraphPathHop[] {
    const chain: IEdge[] = [];
    let cur = toId;
    while (cur !== fromId) {
      const e = parent.get(cur);
      if (!e) break;
      chain.push(e);
      cur = e.from;
    }
    chain.reverse();
    const hops: IGraphPathHop[] = [];
    for (const e of chain) {
      const f = this.snap.nodes.get(e.from);
      const t = this.snap.nodes.get(e.to);
      if (!f || !t) continue;
      const line = edgeLine(e);
      hops.push({ from: f, to: t, kind: e.kind, ...(line !== undefined ? { line } : {}) });
    }
    return hops;
  }

  /**
   * The most-depended-on code in the snapshot: symbols ranked by how many
   * distinct files reference/call them and files ranked by how many distinct
   * files import them. This is the "load-bearing code" view — the surface an
   * agent should change most carefully and a human should understand first.
   * In-degree counts DISTINCT dependent files (a file that calls a symbol
   * ten times counts once), so the rank reflects blast radius, not call volume.
   */
  /**
   * The DIRECT dependents of a node — what breaks if you change it, one hop out.
   * Kind-aware, because the edge that carries "depends on" differs by kind:
   *   - Symbol: the files that reference/call it, PLUS the files declaring its
   *     subtypes (a class that `import type`s an interface has no value-reference
   *     edge, so subtypes must be added explicitly or implementers are missed).
   *     Falls back to the importers of its declaring file when nothing references
   *     the symbol directly.
   *   - File: its importers (`imports-file`).
   *   - Package: the packages that depend on it.
   * The shared building block for impact reverse-closures (CLI + MCP) — keep this
   * the ONE source of truth so the two surfaces never disagree on a symbol's
   * blast radius (they once did: an importers-only closure returned NOTHING for a
   * symbol, a confidently-wrong "nothing breaks").
   */
  directDependentsOf(anchor: INode): readonly INode[] {
    if (anchor.kind === NodeKind.Symbol) {
      const owner = this.declaringFileOf(anchor.id);
      const out = new Map<string, INode>();
      for (const n of this.referencesOf(anchor.id)) {
        if (n.kind === NodeKind.File && n.id !== owner?.id) out.set(n.id, n);
      }
      for (const n of this.callersOf(anchor.id)) {
        if (n.kind === NodeKind.File && n.id !== owner?.id) out.set(n.id, n);
      }
      for (const s of this.subtypesOf(anchor.id)) {
        if (!s.path) continue;
        const fileNode = this.fileByPath.get(s.path);
        if (fileNode && fileNode.id !== owner?.id) out.set(fileNode.id, fileNode);
      }
      if (out.size > 0) return [...out.values()];
      return owner ? [...this.importersOf(owner.id)] : [];
    }
    if (anchor.kind === NodeKind.Package) {
      return this.packageDependents(anchor.id.replace(/^package:/, ''));
    }
    return [...this.importersOf(anchor.id)];
  }

  /**
   * THE reverse closure — the one walk behind `graph impact` (CLI and MCP),
   * the impact engine and test impact (plan §14.1):
   *
   *  - a file reaches its importers (every import kind: value, type-only,
   *    dynamic, `require`, side-effect, `export … from`), and so on from each;
   *  - a symbol root reaches the files that reference, call or subtype it
   *    (without its declaring file), else its declaring file's importers; from
   *    there, as files;
   *  - a package reaches the packages that depend on it, at every depth; package
   *    walks never cross into files.
   *
   * Distance is the shortest number of edges from any root. With
   * `attribution`, `via` is the root at that distance (the smallest id among
   * ties) and `viaCount` the number of tied roots; without it the walk is
   * linear in the edges it crosses. The seen set ends cycles; `maxDepth` is
   * optional. There is no display limit: callers cap what they print and
   * report the true totals.
   */
  reverseClosure(roots: readonly INode[], opts: { maxDepth?: number; attribution?: boolean } = {}): IReverseClosure {
    const next = (node: INode, isRoot: boolean): readonly INode[] => {
      if (node.kind === NodeKind.Package) return this.packageDependents(node.id.replace(/^package:/, ''));
      if (isRoot && node.kind === NodeKind.Symbol) return this.directDependentsOf(node);
      if (node.kind === NodeKind.File) return this.importersOf(node.id);
      return [];
    };
    return this.closureWalk(roots, opts, next);
  }

  /**
   * The FORWARD closure of file roots: the files they import, and the files those
   * import, and so on (every import kind the reverse walk follows, in the other
   * direction). It is the same walk as {@link reverseClosure} (`closureWalk`) with
   * the step turned around, so distance, cycles and `maxDepth` mean the same.
   * Only File nodes are walked; an import that resolved to no file of the
   * generation (a package, an unresolved specifier) is not a node and not reached.
   */
  forwardClosure(roots: readonly INode[], opts: { maxDepth?: number; attribution?: boolean } = {}): IReverseClosure {
    const next = (node: INode): readonly INode[] => (node.kind === NodeKind.File ? this.importsFrom(node.id) : []);
    return this.closureWalk(roots, opts, next);
  }

  /** The one breadth-first walk behind {@link reverseClosure} and {@link forwardClosure}; `next` is the step. */
  private closureWalk(
    roots: readonly INode[],
    opts: { maxDepth?: number; attribution?: boolean },
    next: (node: INode, isRoot: boolean) => readonly INode[],
  ): IReverseClosure {
    const maxDepth = opts.maxDepth !== undefined && opts.maxDepth > 0 ? Math.floor(opts.maxDepth) : Number.POSITIVE_INFINITY;
    const attribution = opts.attribution === true;
    const rootIds = new Set(roots.map((r) => r.id));
    const distanceOf = new Map<string, number>();
    // Root sets only when attribution is asked for. A node reached from one
    // parent shares that parent's set; only a union across parents copies, so
    // a fan-out from one hub costs one set, not one per node.
    const rootsOf = new Map<string, ReadonlySet<string>>();
    const layers: string[][] = [];
    const EMPTY: ReadonlySet<string> = new Set();
    let frontier: Array<{ node: INode; roots: ReadonlySet<string>; isRoot: boolean }> = roots.map((r) => ({
      node: r,
      roots: attribution ? new Set([r.id]) : EMPTY,
      isRoot: true,
    }));
    let depth = 0;
    let depthLimited = false;
    while (frontier.length > 0) {
      if (depth >= maxDepth) {
        depthLimited = frontier.some(({ node, isRoot }) =>
          next(node, isRoot).some((d) => !rootIds.has(d.id) && !distanceOf.has(d.id)),
        );
        break;
      }
      const layer = new Map<string, { node: INode; roots: ReadonlySet<string>; owned: boolean }>();
      for (const { node, roots: from, isRoot } of frontier) {
        for (const dep of next(node, isRoot)) {
          if (rootIds.has(dep.id) || distanceOf.has(dep.id)) continue;
          const cur = layer.get(dep.id);
          if (!cur) {
            layer.set(dep.id, { node: dep, roots: from, owned: false });
          } else if (attribution && cur.roots !== from) {
            let missing = false;
            for (const r of from) {
              if (!cur.roots.has(r)) {
                missing = true;
                break;
              }
            }
            if (missing) {
              const union = cur.owned ? (cur.roots as Set<string>) : new Set(cur.roots);
              for (const r of from) union.add(r);
              cur.roots = union;
              cur.owned = true;
            }
          }
        }
      }
      depth += 1;
      const ids = [...layer.keys()].sort();
      if (ids.length > 0) layers.push(ids);
      for (const [id, { roots: rs }] of layer) {
        distanceOf.set(id, depth);
        if (attribution) rootsOf.set(id, rs);
      }
      frontier = [...layer.values()].map(({ node, roots: rs }) => ({ node, roots: rs, isRoot: false }));
    }
    const reached = new Map<string, IReverseClosureEntry>();
    const viaCache = new Map<ReadonlySet<string>, { via: string; viaCount: number }>();
    for (const [id, d] of distanceOf) {
      if (!attribution) {
        reached.set(id, { id, distance: d });
        continue;
      }
      const rs = rootsOf.get(id)!;
      let v = viaCache.get(rs);
      if (!v) {
        let min: string | undefined;
        for (const r of rs) if (min === undefined || r < min) min = r;
        v = { via: min!, viaCount: rs.size };
        viaCache.set(rs, v);
      }
      reached.set(id, { id, distance: d, via: v.via, viaCount: v.viaCount });
    }
    return { reached, layers, depthLimited };
  }

  /** The file that declares a symbol (the `declares-symbol` source), if known. */
  declaringFileOf(symbolId: string): INode | undefined {
    for (const e of this.inByTo.get(symbolId) ?? []) {
      if (e.kind !== EdgeKind.DeclaresSymbol) continue;
      const n = this.snap.nodes.get(e.from);
      if (n && n.kind === NodeKind.File) return n;
    }
    return undefined;
  }

  /**
   * The workspace's PUBLIC export surface: every construct reachable from a
   * workspace package's root entry (what `import … from '<pkg>'` resolves to),
   * through barrel re-exports, plus the packages that could not be walked and
   * why. Lazy and memoized per snapshot — see {@link enumeratePublicSurface}.
   *
   * Needs an index built with package `entryFile` (round 11); an older index
   * reports its packages under `packagesWithoutEntry` rather than guessing.
   */
  publicExportSurface(): IPublicExportSurface {
    if (this.publicSurfaceMemo === undefined) {
      this.publicSurfaceMemo = enumeratePublicSurface(
        [...this.snap.nodes.values()],
        [...this.snap.edges.values()],
        this.reExportIndex(),
      );
    }
    return this.publicSurfaceMemo;
  }

  /**
   * The symbol id `name` lands on when imported from `filePath`, following
   * barrel re-export chains with the same resolver the reference rewriter and
   * the public surface use. `undefined` when the name resolves to nothing.
   */
  resolveExportedName(filePath: string, name: string): string | undefined {
    return this.reExportIndex().resolveName(filePath, name);
  }

  /**
   * What `import … from '<filePath>'` can bind — the SAME ESM export walk the
   * public surface runs from each package root (own declarations, named and
   * namespace re-exports, `export *` minus defaults, the module's own default).
   * A curated `importPath` that is not a package root is checked with this, so
   * "is it exported, and as the default or a named export?" has one answer.
   */
  moduleExports(filePath: string): IModuleExportWalk {
    if (this.moduleWalkerMemo === undefined) {
      this.moduleWalkerMemo = createModuleExportWalker([...this.snap.nodes.values()], this.reExportIndex());
    }
    return this.moduleWalkerMemo(filePath);
  }

  private reExportIndex(): IReExportIndex {
    if (this.reExportIndexMemo === undefined) {
      this.reExportIndexMemo = buildReExportIndex([...this.snap.nodes.values()], [...this.snap.edges.values()]);
    }
    return this.reExportIndexMemo;
  }

  topHubs(limit = 10, pathPrefix?: string): IGraphHubs {
    // Optional path scope: rank only the load-bearing code WITHIN a subsystem
    // (e.g. `packages/inspector`) — the global hubs are dominated by the biggest
    // packages, but an agent working in one area wants that area's hubs. The
    // in-degree still counts ALL dependents (anyone in the repo), answering
    // "within this dir, what is most depended-on?".
    const prefix = pathPrefix ? pathPrefix.replace(/\\/g, '/').replace(/\/+$/, '') : undefined;
    const inScope = (path: string | undefined): boolean =>
      !prefix || (path !== undefined && (path === prefix || path.startsWith(prefix + '/')));
    const symbolDeps = new Map<string, Set<string>>();
    const fileDeps = new Map<string, Set<string>>();
    for (const [toId, edges] of this.inByTo) {
      const target = this.snap.nodes.get(toId);
      if (!target) continue;
      if (!inScope(target.path)) continue;
      if (target.kind === NodeKind.Symbol) {
        const set = new Set<string>();
        for (const e of edges) {
          if (e.kind === EdgeKind.ReferencesSymbol || e.kind === EdgeKind.CallsSymbol) {
            set.add(e.from); // reference/call edges originate on a file node
          } else if (e.kind === EdgeKind.ExtendsSymbol || e.kind === EdgeKind.ImplementsSymbol) {
            // Heritage edges originate on the SUBTYPE symbol — count its file so
            // an interface implemented only via `import type` (no reference edge)
            // still ranks as load-bearing, at the same file granularity.
            const sub = this.snap.nodes.get(e.from);
            set.add(sub?.path ? `file:${sub.path}` : e.from);
          }
        }
        if (set.size > 0) symbolDeps.set(toId, set);
      } else if (target.kind === NodeKind.File) {
        const set = new Set<string>();
        for (const e of edges) {
          if (e.kind === EdgeKind.ImportsFile) set.add(e.from);
        }
        if (set.size > 0) fileDeps.set(toId, set);
      }
    }
    const cap = Math.max(0, limit);
    const toHubs = (m: Map<string, Set<string>>): IGraphHub[] => {
      const arr: IGraphHub[] = [];
      for (const [id, set] of m) {
        const node = this.snap.nodes.get(id);
        if (node) arr.push({ node, inDegree: set.size });
      }
      arr.sort((a, b) => b.inDegree - a.inDegree || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id));
      return arr.slice(0, cap);
    };
    return { symbols: toHubs(symbolDeps), files: toHubs(fileDeps) };
  }
}

function filterByPackage(list: readonly INode[], pkg?: string): INode[] {
  if (!pkg) return [...list];
  const prefix = pkg + '/';
  return list.filter((n) => {
    if (!n.path) return false;
    // Workspace packages live at `packages/<slug>/...`. Without a path-
    // alias map at query time, the cheap proxy is "path starts with the
    // package directory prefix". Caller passes the directory, not the
    // package name, for now.
    return n.path === pkg || n.path.startsWith(prefix);
  });
}
