import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import { loadTsconfigPaths, type ITsconfigPathsMap } from '@shrkcrft/boundaries';
import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';
import type { IGraphManifest } from '../schema/manifest.ts';
import type { INode } from '../schema/node.ts';
import { NodeKind } from '../schema/node-kind.ts';
import { readSourceFile } from '../store/file-fingerprint.ts';
import { summarizeCycles } from '../query/cycle-detection.ts';
import { detectWorkspacePackages, type IWorkspacePackage } from './detect-workspace.ts';
import {
  buildGraphEdge,
  buildPackageDirIndex,
  completeContribution,
  extractContribution,
  findOwningPackage,
  type IFileContribution,
  type IPackageDirIndex,
} from './file-contribution.ts';
import { checkGraphDeadline, type GraphDeadline } from './graph-deadline.ts';
import { walkGraphSources } from './graph-walk.ts';
import { buildPackageNode } from './package-node.ts';
import { buildReExportIndex } from './re-export-index.ts';
import { assetProbePath, createImportResolverContext, type IImportResolverContext } from './resolve-imports.ts';
import { rewriteReExportedEdges } from './resolve-reexports.ts';
import { summarizeUnresolvedImports } from './unresolved-imports.ts';

/** A whole graph in memory, ready to be written as a generation. */
export interface IInMemoryGraph {
  nodes: Map<string, INode>;
  edges: Map<string, IEdge>;
  files: Map<string, IFileFingerprint>;
  workspaces: readonly IWorkspacePackage[];
  tsconfigPaths: ITsconfigPathsMap;
}

/** The resolver inputs every builder starts from (read once per build). */
export interface IGraphBuildInputs {
  workspaces: readonly IWorkspacePackage[];
  tsconfigPaths: ITsconfigPathsMap;
  resolverCtx: IImportResolverContext;
  packageDirIndex: IPackageDirIndex;
}

export function readGraphBuildInputs(projectRoot: string): IGraphBuildInputs {
  const workspaces = detectWorkspacePackages(projectRoot);
  const resolverCtx = createImportResolverContext(projectRoot, workspaces);
  return {
    workspaces,
    tsconfigPaths: resolverCtx.tsconfigPaths,
    resolverCtx,
    packageDirIndex: buildPackageDirIndex(workspaces),
  };
}

/**
 * SHA-256 of the tsconfig path aliases as the resolver loaded them (`baseUrl`
 * and every alias with its targets, in load order). Stored in the manifest;
 * freshness recomputes it, so an alias change is a configuration change.
 */
export function tsconfigPathsDigest(paths: ITsconfigPathsMap): string {
  return createHash('sha256')
    .update(JSON.stringify([paths.baseUrl, [...paths.aliases.entries()]]))
    .digest('hex');
}

/** `tsconfigPathsDigest` of the tsconfig files on disk now. */
export function currentTsconfigPathsDigest(projectRoot: string): string {
  return tsconfigPathsDigest(loadTsconfigPaths(projectRoot));
}

export interface IFullBuildOptions {
  extraIgnore?: readonly string[];
  /** Cap the number of files indexed (tests); 0 = unlimited. */
  maxFiles?: number;
  deadline?: GraphDeadline;
}

/**
 * Build the whole graph from the working tree, in memory: every source file
 * through {@link extractContribution}, then the cross-file passes (stitching,
 * the barrel re-export rewrite, package dependencies) with the same functions
 * the incremental refresh uses.
 */
export function buildGraphInMemory(projectRoot: string, options: IFullBuildOptions = {}): IInMemoryGraph {
  const ignore = new Set(options.extraIgnore ?? []);
  const sources: Array<{ abs: string }> = [];
  walkGraphSources(
    projectRoot,
    { extraIgnore: ignore, deadline: options.deadline, limit: options.maxFiles ?? 0 },
    (abs) => sources.push({ abs }),
  );
  sources.sort((a, b) => (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0));

  const inputs = readGraphBuildInputs(projectRoot);
  const contributions: IFileContribution[] = [];
  for (const { abs } of sources) {
    checkGraphDeadline(options.deadline, 'extraction');
    let read;
    try {
      read = readSourceFile(abs, projectRoot);
    } catch {
      continue; // Deleted or unreadable since the walk listed it.
    }
    contributions.push(extractContribution(read, abs, inputs.resolverCtx, inputs.packageDirIndex));
  }

  const nodes = new Map<string, INode>();
  const files = new Map<string, IFileFingerprint>();
  for (const p of inputs.workspaces) {
    const n = buildPackageNode(p, projectRoot);
    nodes.set(n.id, n);
  }
  const defaultExportNameByPath = new Map<string, string | undefined>();
  const linkEdges: IEdge[] = [];
  for (const c of contributions) {
    files.set(c.fingerprint.path, c.fingerprint);
    for (const n of c.nodes) nodes.set(n.id, n);
    const fileNode = c.nodes.find((n) => n.kind === NodeKind.File);
    defaultExportNameByPath.set(
      c.fingerprint.path,
      (fileNode?.data?.['defaultExportName'] as string | undefined) ?? undefined,
    );
    for (const e of c.edges) {
      if (e.kind === EdgeKind.ImportsFile || e.kind === EdgeKind.ReExportsSymbol) linkEdges.push(e);
    }
  }
  // The re-export index reads symbols, default-export names, import targets
  // and re-exports — never the reference edges the rewrite changes.
  const index = buildReExportIndex([...nodes.values()], linkEdges);
  const edges = new Map<string, IEdge>();
  for (const c of contributions) {
    checkGraphDeadline(options.deadline, 'stitching');
    for (const e of completeContribution(c, defaultExportNameByPath, (es) => rewriteReExportedEdges(es, index))) {
      edges.set(e.id, e);
    }
  }
  for (const e of packageDependsOnEdges(edges.values(), inputs.packageDirIndex)) edges.set(e.id, e);
  return { nodes, edges, files, workspaces: inputs.workspaces, tsconfigPaths: inputs.tsconfigPaths };
}

/** The source tag of derived package-dependency edges (both builders). */
const PACKAGE_DEPENDS_SOURCE = 'index-builder@v1';

/**
 * Package → package dependency edges, aggregated from file imports that cross
 * package directories. `count` is the number of distinct importing-file →
 * imported-file pairs.
 */
export function packageDependsOnEdges(edges: Iterable<IEdge>, index: IPackageDirIndex): IEdge[] {
  if (index.entries.length === 0) return [];
  const pairs = new Map<string, { from: string; to: string; count: number }>();
  for (const e of edges) {
    if (e.kind !== EdgeKind.ImportsFile) continue;
    if (!e.from.startsWith('file:') || !e.to.startsWith('file:')) continue;
    const fromPkg = findOwningPackage(e.from.slice(5), index);
    const toPkg = findOwningPackage(e.to.slice(5), index);
    if (!fromPkg || !toPkg || fromPkg.name === toPkg.name) continue;
    const k = `${fromPkg.name}|${toPkg.name}`;
    const cur = pairs.get(k);
    if (cur) cur.count += 1;
    else pairs.set(k, { from: fromPkg.name, to: toPkg.name, count: 1 });
  }
  const out: IEdge[] = [];
  for (const { from, to, count } of pairs.values()) {
    out.push(buildGraphEdge(`package:${from}`, `package:${to}`, EdgeKind.PackageDependsOn, PACKAGE_DEPENDS_SOURCE, { count }));
  }
  return out;
}

/** The manifest fields computed from a graph (everything but schema, digest, generation). */
export function manifestFieldsOf(
  graph: IInMemoryGraph,
  projectRoot: string,
  durationMs: number,
): Omit<IGraphManifest, 'schema' | 'digest' | 'generation'> {
  const nodeList = [...graph.nodes.values()];
  const edgeList = [...graph.edges.values()];
  const cycles = summarizeCycles(nodeList, edgeList);
  const unresolved = summarizeUnresolvedImports(edgeList);
  return {
    projectRoot,
    lastIndexedAt: new Date().toISOString(),
    lastIndexDurationMs: durationMs,
    filesIndexed: graph.files.size,
    workspacePackages: graph.workspaces.map((w) => w.name),
    nodesByKind: {},
    edgesByKind: {},
    cycleCount: cycles.cycleCount,
    largestCycleSize: cycles.largestCycleSize,
    filesInCycles: cycles.filesInCycles,
    typeOnlyLoopCount: cycles.typeOnlyLoopCount,
    unresolvedImportCount: unresolved.unresolvedImportCount,
    filesWithUnresolvedImports: unresolved.filesWithUnresolvedImports,
    unresolvedImportSamples: unresolved.unresolvedImportSamples,
    tsconfigPathsDigest: tsconfigPathsDigest(graph.tsconfigPaths),
    assetProbes: assetProbesOf(edgeList),
  };
}

/** The relative asset imports of a graph and whether each file existed (`asset:` vs `unresolved:`). */
export function assetProbesOf(edges: Iterable<IEdge>): Record<string, boolean> {
  const out = new Map<string, boolean>();
  for (const e of edges) {
    if (e.kind !== EdgeKind.ImportsFile || !e.from.startsWith('file:')) continue;
    const isAsset = e.to.startsWith('asset:');
    if (!isAsset && !e.to.startsWith('unresolved:')) continue;
    const spec = e.to.slice(isAsset ? 6 : 11);
    const path = assetProbePath(spec, e.from.slice(5));
    if (path !== undefined) out.set(path, isAsset);
  }
  return Object.fromEntries([...out].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}
