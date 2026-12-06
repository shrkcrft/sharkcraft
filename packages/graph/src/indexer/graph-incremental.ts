import { existsSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';
import type { INode } from '../schema/node.ts';
import { NodeKind } from '../schema/node-kind.ts';
import { type IReadSourceFile, readSourceFile } from '../store/file-fingerprint.ts';
import { canonicalEdges, mergeEdgeOccurrences } from './edge-merge.ts';
import {
  buildGraphEdge,
  completeContribution,
  extractContribution,
  type IFileContribution,
  importTargetId,
  ownerPathOf,
} from './file-contribution.ts';
import { checkGraphDeadline, type GraphDeadline } from './graph-deadline.ts';
import {
  type IGraphBuildInputs,
  type IInMemoryGraph,
  packageDependsOnEdges,
} from './graph-build.ts';
import { isContainedRelPath, isGraphIndexablePath } from './graph-source-path.ts';
import { buildPackageNode } from './package-node.ts';
import { createReExportIndex, reExportFactsOfFile } from './re-export-index.ts';
import { probeBasesOf, requestedBases, resolveImport } from './resolve-imports.ts';
import { resolveStitchedTarget, rewriteReExportedEdges, stitchedTargetsOf } from './resolve-reexports.ts';

/** A file the refresh depends on changed while the refresh ran: nothing is published. */
export class GraphInputsChangedDuringRefresh extends Error {
  constructor(public readonly path: string) {
    super(`${path} changed while the index was refreshed`);
    this.name = 'GraphInputsChangedDuringRefresh';
  }
}

export interface IIncrementalDelta {
  /** Paths to re-check (modified or added); unchanged content is skipped. */
  changed: readonly string[];
  /** Paths removed from disk. */
  deleted: readonly string[];
  /** Paths whose stat changed but whose content did not: only their fingerprint is renewed. */
  touched?: readonly string[];
}

export interface IIncrementalOutcome {
  graph: IInMemoryGraph;
  /** Files re-extracted because their content changed or they are new. */
  updated: string[];
  /** Files removed from the graph. */
  deleted: string[];
  /** Listed as changed, but their content was unchanged. */
  skipped: string[];
  /**
   * Unchanged files re-read: an import of theirs resolves differently, a file
   * they default-import changed its default name, or an edge of theirs split.
   */
  restitched: string[];
}

/**
 * Apply a delta to a loaded generation so that the result equals a full build
 * of the same tree. Cost grows with the delta and what depends on it, never
 * with the store size times the delta: every file's nodes and edges are found
 * through an owner index instead of a scan per file (the measured RC-1).
 *
 * Besides the changed files, the files re-processed are exactly those whose
 * stored edges can now be wrong:
 *  - imports an added or deleted file can re-resolve (a candidate the resolver
 *    probes for the import is that file: a new `foo.ts` shadowing
 *    `foo/index.ts`, a deletion handing an import back), and every import
 *    recorded unresolved or as an asset (re-checked each time);
 *  - importers of a file whose default-export name changed (their default
 *    imports were stitched to it).
 * Reference edges of other files whose barrel chain changed (a file whose
 * symbols, default name or re-exports changed, and every barrel re-exporting
 * it) are re-targeted in place from the targets they were stitched to
 * (`via`), through the same rewrite rule — without re-reading those files.
 *
 * Mutates `base` (it is not needed afterwards; the previous generation stays
 * on disk).
 */
export function applyIncrementalUpdate(
  base: IGraphSnapshot,
  delta: IIncrementalDelta,
  projectRoot: string,
  inputs: IGraphBuildInputs,
  deadline: GraphDeadline,
): IIncrementalOutcome {
  const nodes = base.nodes as Map<string, INode>;
  const edges = base.edges as Map<string, IEdge>;
  const files = base.files as Map<string, IFileFingerprint>;
  const owned = OwnerIndex.build(nodes, edges);
  const importers = importersIndex(edges);

  // ── classify ────────────────────────────────────────────────────────────
  const updated: string[] = [];
  const deleted: string[] = [];
  const skipped: string[] = [];
  const reads = new Map<string, IReadSourceFile>();
  for (const rel of delta.deleted) {
    if (files.has(rel) || owned.has(rel)) deleted.push(rel);
  }
  for (const rel of delta.changed) {
    checkGraphDeadline(deadline, 'extraction');
    if (!isContainedRelPath(rel)) continue;
    const abs = nodePath.resolve(projectRoot, rel);
    if (!isRegularFile(abs)) {
      if (files.has(rel) || owned.has(rel)) deleted.push(rel);
      continue;
    }
    if (!isGraphIndexablePath(rel)) continue;
    let read: IReadSourceFile;
    try {
      read = readSourceFile(abs, projectRoot);
    } catch {
      if (files.has(rel)) deleted.push(rel);
      continue;
    }
    const old = files.get(rel);
    if (old && old.sha1 === read.fingerprint.sha1) {
      files.set(rel, read.fingerprint);
      skipped.push(rel);
      continue;
    }
    reads.set(rel, read);
    updated.push(rel);
  }
  for (const rel of delta.touched ?? []) {
    if (reads.has(rel) || !files.has(rel) || !isContainedRelPath(rel)) continue;
    const abs = nodePath.resolve(projectRoot, rel);
    try {
      const read = readSourceFile(abs, projectRoot);
      if (read.fingerprint.sha1 === files.get(rel)!.sha1) files.set(rel, read.fingerprint);
      else {
        reads.set(rel, read);
        updated.push(rel);
      }
    } catch {
      // Gone since freshness: the next check reports it deleted.
    }
  }
  const deletedSet = new Set(deleted);
  const reprocess = new Set<string>(updated);
  const reresolved: string[] = [];

  // ── imports an added or deleted file can re-resolve; unresolved/asset re-checks
  const addedOrDeleted = [...deleted, ...updated.filter((p) => !owned.hasFile(p))];
  const probeBases = new Set<string>();
  for (const rel of addedOrDeleted) for (const b of probeBasesOf(nodePath.resolve(projectRoot, rel))) probeBases.add(b);
  // A non-relative specifier's bases do not depend on the importer.
  const bareBases = new Map<string, string[]>();
  const basesOf = (spec: string, ownerAbs: string): string[] => {
    if (spec.startsWith('.')) return requestedBases(spec, ownerAbs, inputs.resolverCtx);
    let b = bareBases.get(spec);
    if (b === undefined) {
      b = requestedBases(spec, ownerAbs, inputs.resolverCtx);
      bareBases.set(spec, b);
    }
    return b;
  };
  for (const e of edges.values()) {
    if (e.kind !== EdgeKind.ImportsFile || !e.from.startsWith('file:')) continue;
    const owner = e.from.slice(5);
    if (reprocess.has(owner) || deletedSet.has(owner) || !isContainedRelPath(owner)) continue;
    const recheck = e.to.startsWith('unresolved:') || e.to.startsWith('asset:');
    if (!recheck && probeBases.size === 0) continue;
    const ownerAbs = nodePath.resolve(projectRoot, owner);
    for (const spec of specifiersOf(e)) {
      if (!recheck && !basesOf(spec, ownerAbs).some((b) => probeBases.has(b))) continue;
      if (importTargetId(resolveImport(spec, ownerAbs, inputs.resolverCtx)) !== e.to) {
        if (!reprocess.has(owner)) reresolved.push(owner);
        reprocess.add(owner);
        break;
      }
    }
  }

  // ── extract every re-processed file; signatures before and after ───────
  const oldSignature = new Map<string, string>();
  const newSignature = new Map<string, string>();
  const contributions = new Map<string, IFileContribution>();
  // Re-export relationships, target file → files re-exporting from it: the
  // old graph's (for unchanged barrels) and the re-processed files' new ones.
  const oldReExporters = reExportersIndex(edges, owned);
  const newReExporters = new Map<string, Set<string>>();
  const extract = (rel: string): void => {
    if (!isContainedRelPath(rel)) return; // a store-supplied path outside the project is never read
    oldSignature.set(rel, owned.has(rel) ? surfaceSignature(owned.edgesOf(rel, edges), owned.nodesOf(rel, nodes)) : '');
    let read = reads.get(rel);
    reads.delete(rel); // the text is not needed after extraction
    if (read === undefined) {
      const abs = nodePath.resolve(projectRoot, rel);
      try {
        read = readSourceFile(abs, projectRoot);
      } catch {
        deletedSet.add(rel);
        deleted.push(rel);
        return;
      }
    }
    checkGraphDeadline(deadline, 'extraction');
    const c = extractContribution(read, nodePath.resolve(projectRoot, rel), inputs.resolverCtx, inputs.packageDirIndex);
    contributions.set(rel, c);
    newSignature.set(rel, surfaceSignature(c.edges, c.nodes));
    for (const t of reExportTargetsOf(c.edges)) addTo(newReExporters, t, rel);
  };
  for (const rel of [...reprocess].sort()) extract(rel);
  for (const rel of deletedSet) {
    if (!oldSignature.has(rel)) {
      oldSignature.set(rel, surfaceSignature(owned.edgesOf(rel, edges), owned.nodesOf(rel, nodes)));
    }
  }

  // ── files whose export surface changed (seeds). A changed default-export
  // name changes what its importers' default imports were stitched to, so its
  // direct importers are re-stitched; every other dependent edge is
  // re-targeted below without re-reading its file.
  const restitched: string[] = [];
  const seeds = new Set<string>();
  const compared = new Set<string>();
  for (;;) {
    const more = new Set<string>();
    for (const rel of [...contributions.keys(), ...deletedSet]) {
      if (compared.has(rel)) continue;
      compared.add(rel);
      if (oldSignature.get(rel) === (newSignature.get(rel) ?? '')) continue;
      seeds.add(rel);
      if (defaultNameOf(owned.nodesOf(rel, nodes)) !== defaultNameOf(contributions.get(rel)?.nodes ?? [])) {
        for (const g of importers.get(rel) ?? []) if (!contributions.has(g) && !deletedSet.has(g)) more.add(g);
      }
    }
    if (more.size === 0) break;
    for (const g of [...more].sort()) {
      extract(g);
      if (contributions.has(g)) restitched.push(g);
    }
  }
  // The seeds and every file that re-exports from them, transitively (old or
  // new re-export edges): a chain resolution that visits one of these can now
  // end elsewhere.
  const chainAffected = new Set<string>();
  const queue = [...seeds];
  for (const x of queue) chainAffected.add(x);
  while (queue.length > 0) {
    const x = queue.pop()!;
    for (const g of [...(oldReExporters.get(x) ?? []), ...(newReExporters.get(x) ?? [])]) {
      if (deletedSet.has(g) || chainAffected.has(g)) continue;
      chainAffected.add(g);
      queue.push(g);
    }
  }

  // ── apply: drop old contributions, add the new ones ────────────────────
  checkGraphDeadline(deadline, 'apply');
  const applyContributions = (rels: Iterable<string>): void => {
    for (const rel of rels) {
      for (const id of owned.edgesIdsOf(rel)) edges.delete(id);
      for (const id of owned.nodeIdsOf(rel)) nodes.delete(id);
      files.delete(rel);
      owned.forget(rel);
      const c = contributions.get(rel);
      if (!c) continue;
      files.set(rel, c.fingerprint);
      for (const n of c.nodes) nodes.set(n.id, n);
      owned.setNodes(rel, c.nodes.map((n) => n.id));
      // Merged now, so the barrel index below sees every specifier of an import.
      const own = canonicalEdges(c.edges);
      for (const e of own) edges.set(e.id, e);
      owned.setEdges(rel, own.map((e) => e.id));
    }
  };
  applyContributions([...deletedSet, ...contributions.keys()]);

  // ── stitch + rewrite the re-processed files against the new graph ──────
  const defaultExportNameByPath = new Map<string, string | undefined>();
  for (const n of nodes.values()) {
    if (n.kind === NodeKind.File && n.path) {
      defaultExportNameByPath.set(n.path, (n.data?.['defaultExportName'] as string | undefined) ?? undefined);
    }
  }
  const factsCache = new Map<string, ReturnType<typeof reExportFactsOfFile>>();
  const index = createReExportIndex({
    hasSymbol: (id) => nodes.get(id)?.kind === NodeKind.Symbol,
    defaultExportNameOf: (file) => defaultExportNameByPath.get(file) ?? undefined,
    factsOf: (file) => {
      if (!factsCache.has(file)) factsCache.set(file, reExportFactsOfFile(owned.edgesOf(file, edges)));
      return factsCache.get(file);
    },
  });
  const stitch = (rels: Iterable<string>): void => {
    for (const rel of rels) {
      const c = contributions.get(rel);
      if (!c) continue;
      checkGraphDeadline(deadline, 'stitching');
      const complete = completeContribution(c, defaultExportNameByPath, (es) => rewriteReExportedEdges(es, index));
      for (const id of owned.edgesIdsOf(rel)) edges.delete(id);
      for (const e of complete) edges.set(e.id, e);
      owned.setEdges(rel, complete.map((e) => e.id));
    }
  };
  stitch(contributions.keys());

  // ── re-target the edges of unchanged files whose barrel chain changed ───
  // Each reference edge keeps the targets it was stitched to (`via`); one whose
  // stitched target lies in a changed chain is resolved again through the same
  // rewrite rule. An edge whose stitched targets now resolve to different
  // symbols cannot be split without its file, so that file is re-stitched.
  if (chainAffected.size > 0) {
    checkGraphDeadline(deadline, 'retarget');
    const changes: Array<{ old: IEdge; next: IEdge }> = [];
    const splitOwners = new Set<string>();
    // Many consumers share one stitched target (a barrel's name): resolve each once.
    const resolved = new Map<string, string>();
    const resolveOnce = (t: string): string => {
      let f = resolved.get(t);
      if (f === undefined) {
        f = resolveStitchedTarget(t, index);
        resolved.set(t, f);
      }
      return f;
    };
    for (const e of edges.values()) {
      if (!SYMBOL_TARGET_KINDS.has(e.kind)) continue;
      const owner = ownerPathOf(e.from);
      if (owner === undefined || contributions.has(owner)) continue;
      const stitched = stitchedTargetsOf(e);
      if (!stitched.some((t) => chainAffected.has(ownerPathOf(t) ?? ''))) continue;
      const finals = new Set(stitched.map(resolveOnce));
      if (finals.size === 1 && finals.has(e.to)) continue;
      if (finals.size > 1) {
        splitOwners.add(owner);
        continue;
      }
      const to = [...finals][0]!;
      const { via: _drop, ...data } = (e.data ?? {}) as Record<string, unknown>;
      const onlySelf = stitched.length === 1 && stitched[0] === to;
      changes.push({
        old: e,
        next: { ...e, id: buildGraphEdge(e.from, to, e.kind, e.source).id, to, data: { ...data, ...(onlySelf ? {} : { via: stitched }) } },
      });
    }
    // Every changed edge leaves first, then every re-targeted edge joins (merged
    // with an edge of the same id that stays or joins). Applying them one by
    // one would let a re-targeted edge merge into an edge a later change then
    // removes — two edges of one file swapping targets.
    const applied = changes.filter(({ old }) => !splitOwners.has(ownerPathOf(old.from)!));
    const left = new Map<string, Set<string>>();
    for (const { old } of applied) {
      edges.delete(old.id);
      const owner = ownerPathOf(old.from)!;
      let ids = left.get(owner);
      if (!ids) {
        ids = new Set();
        left.set(owner, ids);
      }
      ids.add(old.id);
    }
    const joined = new Map<string, Set<string>>();
    for (const { old, next } of applied) {
      const existing = edges.get(next.id);
      edges.set(next.id, existing ? mergeEdgeOccurrences([existing, next]) : next);
      const owner = ownerPathOf(old.from)!;
      let ids = joined.get(owner);
      if (!ids) {
        ids = new Set();
        joined.set(owner, ids);
      }
      ids.add(next.id);
    }
    for (const [owner, removed] of left) {
      const keep = owned.edgesIdsOf(owner).filter((id) => !removed.has(id));
      owned.setEdges(owner, [...new Set([...keep, ...(joined.get(owner) ?? [])])]);
    }
    if (splitOwners.size > 0) {
      const rels = [...splitOwners].sort();
      for (const rel of rels) {
        extract(rel);
        if (contributions.has(rel)) restitched.push(rel);
        // Chain resolutions of this pass were computed with this file's stored
        // surface; if its content moved meanwhile, nothing from this pass is
        // published (the next refresh starts over).
        if (oldSignature.get(rel) !== (newSignature.get(rel) ?? '')) {
          throw new GraphInputsChangedDuringRefresh(rel);
        }
      }
      applyContributions(rels);
      factsCache.clear();
      stitch(rels);
    }
  }

  // ── global, derived: package nodes and package dependencies ────────────
  for (const [id, e] of edges) if (e.kind === EdgeKind.PackageDependsOn) edges.delete(id);
  for (const [id, n] of nodes) if (n.kind === NodeKind.Package) nodes.delete(id);
  for (const p of inputs.workspaces) {
    const n = buildPackageNode(p, projectRoot);
    nodes.set(n.id, n);
  }
  for (const e of packageDependsOnEdges(edges.values(), inputs.packageDirIndex)) edges.set(e.id, e);

  return {
    graph: { nodes, edges, files, workspaces: inputs.workspaces, tsconfigPaths: inputs.tsconfigPaths },
    updated: updated.filter((p) => !deletedSet.has(p)),
    deleted,
    skipped,
    restitched: [...new Set([...reresolved, ...restitched])].filter((p) => !deletedSet.has(p)).sort(),
  };
}

/**
 * What other files' stored edges were derived from: the file's symbols, its
 * default-export name, and its re-exports with the targets their specifiers
 * resolve to. Equal signatures mean no importer's stitched or rewritten edge
 * can differ.
 */
function defaultNameOf(nodes: Iterable<INode>): string {
  for (const n of nodes) if (n.kind === NodeKind.File) return String(n.data?.['defaultExportName'] ?? '');
  return '';
}

const SYMBOL_TARGET_KINDS: ReadonlySet<string> = new Set([
  EdgeKind.CallsSymbol,
  EdgeKind.ReferencesSymbol,
  EdgeKind.ExtendsSymbol,
  EdgeKind.ImplementsSymbol,
]);

function surfaceSignature(edges: Iterable<IEdge>, nodes: Iterable<INode>): string {
  const symbols: string[] = [];
  let defaultName = '';
  for (const n of nodes) {
    if (n.kind === NodeKind.Symbol) symbols.push(n.id.slice(n.id.indexOf('#') + 1));
    else if (n.kind === NodeKind.File) defaultName = String(n.data?.['defaultExportName'] ?? '');
  }
  const facts = reExportFactsOfFile(edges);
  const reExports = (facts?.reExports ?? []).map(
    (re) => `${re.star ? '*' : re.name}|${re.localName ?? ''}|${re.namespace ? 'ns' : ''}|${re.specifier}>${facts?.importTargets.get(re.specifier) ?? ''}`,
  );
  return JSON.stringify([symbols.sort(), defaultName, reExports.sort()]);
}

/** The files a file's re-exports resolve to (through its own import edges). */
function reExportTargetsOf(edges: Iterable<IEdge>): string[] {
  const facts = reExportFactsOfFile(edges);
  if (!facts) return [];
  const out: string[] = [];
  for (const re of facts.reExports) {
    const t = facts.importTargets.get(re.specifier);
    if (t !== undefined) out.push(t);
  }
  return out;
}

/** Target file → the files re-exporting from it, over the stored graph. */
function reExportersIndex(edges: ReadonlyMap<string, IEdge>, owned: OwnerIndex): Map<string, Set<string>> {
  const owners = new Set<string>();
  for (const e of edges.values()) {
    if (e.kind === EdgeKind.ReExportsSymbol && e.from.startsWith('file:')) owners.add(e.from.slice(5));
  }
  const out = new Map<string, Set<string>>();
  for (const g of owners) for (const t of reExportTargetsOf(owned.edgesOf(g, edges))) addTo(out, t, g);
  return out;
}

function addTo(m: Map<string, Set<string>>, k: string, v: string): void {
  let s = m.get(k);
  if (!s) {
    s = new Set();
    m.set(k, s);
  }
  s.add(v);
}

function specifiersOf(e: IEdge): string[] {
  const out: string[] = [];
  const spec = e.data?.['specifier'];
  if (typeof spec === 'string') out.push(spec);
  const more = e.data?.['specifiers'];
  if (Array.isArray(more)) for (const m of more) if (typeof m === 'string' && m !== spec) out.push(m);
  return out;
}

function importersIndex(edges: ReadonlyMap<string, IEdge>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of edges.values()) {
    if (e.kind !== EdgeKind.ImportsFile || !e.from.startsWith('file:') || !e.to.startsWith('file:')) continue;
    const to = e.to.slice(5);
    let s = out.get(to);
    if (!s) {
      s = new Set();
      out.set(to, s);
    }
    s.add(e.from.slice(5));
  }
  return out;
}

function isRegularFile(abs: string): boolean {
  try {
    return existsSync(abs) && statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** File path → the node and edge ids it owns (a file's node, its symbols, every edge out of them). */
class OwnerIndex {
  private readonly nodeIds = new Map<string, string[]>();
  private readonly edgeIds = new Map<string, string[]>();

  static build(nodes: ReadonlyMap<string, INode>, edges: ReadonlyMap<string, IEdge>): OwnerIndex {
    const idx = new OwnerIndex();
    for (const id of nodes.keys()) {
      const owner = ownerPathOf(id);
      if (owner !== undefined) push(idx.nodeIds, owner, id);
    }
    for (const e of edges.values()) {
      const owner = ownerPathOf(e.from);
      if (owner !== undefined) push(idx.edgeIds, owner, e.id);
    }
    return idx;
  }

  has(rel: string): boolean {
    return this.nodeIds.has(rel) || this.edgeIds.has(rel);
  }

  hasFile(rel: string): boolean {
    return (this.nodeIds.get(rel) ?? []).includes(`file:${rel}`);
  }

  nodeIdsOf(rel: string): readonly string[] {
    return this.nodeIds.get(rel) ?? [];
  }

  edgesIdsOf(rel: string): readonly string[] {
    return this.edgeIds.get(rel) ?? [];
  }

  nodesOf(rel: string, nodes: ReadonlyMap<string, INode>): INode[] {
    const out: INode[] = [];
    for (const id of this.nodeIdsOf(rel)) {
      const n = nodes.get(id);
      if (n) out.push(n);
    }
    return out;
  }

  edgesOf(rel: string, edges: ReadonlyMap<string, IEdge>): IEdge[] {
    const out: IEdge[] = [];
    for (const id of this.edgesIdsOf(rel)) {
      const e = edges.get(id);
      if (e) out.push(e);
    }
    return out;
  }

  forget(rel: string): void {
    this.nodeIds.delete(rel);
    this.edgeIds.delete(rel);
  }

  setNodes(rel: string, ids: string[]): void {
    this.nodeIds.set(rel, ids);
  }

  setEdges(rel: string, ids: string[]): void {
    this.edgeIds.set(rel, ids);
  }
}

function push(m: Map<string, string[]>, k: string, v: string): void {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}
