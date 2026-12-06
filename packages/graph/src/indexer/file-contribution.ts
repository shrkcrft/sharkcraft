import { createHash } from 'node:crypto';
import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';
import type { INode } from '../schema/node.ts';
import { NodeKind } from '../schema/node-kind.ts';
import type { IReadSourceFile } from '../store/file-fingerprint.ts';
import type { IWorkspacePackage } from './detect-workspace.ts';
import { canonicalEdges, canonicalNodes } from './edge-merge.ts';
import {
  EXTRACT_TS_FILE_SOURCE,
  extractTsFile,
  stitchPerFileReferences,
  type IExtractedFile,
} from './extract-ts-file.ts';
import { extractPythonFile } from './extract-python-file.ts';
import { extractGoFile } from './extract-go-file.ts';
import { extractJavaFile } from './extract-java-file.ts';
import { extractRustFile } from './extract-rust-file.ts';
import { extractKotlinFile } from './extract-kotlin-file.ts';
import { extractRubyFile } from './extract-ruby-file.ts';
import { extractCsharpFile } from './extract-csharp-file.ts';
import { extractElixirFile } from './extract-elixir-file.ts';
import { extractPhpFile } from './extract-php-file.ts';
import { extractDartFile } from './extract-dart-file.ts';
import { extractSwiftFile } from './extract-swift-file.ts';
import {
  ImportResolution,
  resolveImport,
  type IImportResolverContext,
  type IResolvedImport,
} from './resolve-imports.ts';

/**
 * Everything one source file contributes to the graph before the cross-file
 * passes: its file and symbol nodes, and the edges it owns (declarations,
 * re-exports, package membership, resolved imports). The full build and the
 * incremental refresh both build files through this, so a file's contribution
 * never depends on which path indexed it.
 */
export interface IFileContribution {
  fingerprint: IFileFingerprint;
  nodes: readonly INode[];
  /** Owned edges except references/calls/heritage (those are stitched later). */
  edges: readonly IEdge[];
  extracted: IExtractedFile;
  /** Specifier → resolved target path (undefined when not a file). */
  resolvedSpec: ReadonlyMap<string, string | undefined>;
}

/**
 * THE id of an import's target — one function for both builders: a file, an
 * existing non-code asset, an external package, or an unresolved specifier.
 */
export function importTargetId(r: IResolvedImport): string {
  if (r.targetPath) return `file:${r.targetPath}`;
  if (r.kind === ImportResolution.External) return `external:${r.specifier}`;
  if (r.kind === ImportResolution.Asset) return `asset:${r.specifier}`;
  return `unresolved:${r.specifier}`;
}

export function buildGraphEdge(
  from: string,
  to: string,
  kind: EdgeKind,
  source: string,
  data?: Readonly<Record<string, unknown>>,
): IEdge {
  return {
    id: createHash('sha1').update(`${from}|${to}|${kind}`).digest('hex'),
    from,
    to,
    kind,
    source,
    ...(data ? { data } : {}),
  };
}

/** Per-language extractor dispatch (one table for both builders). */
export function extractByLanguage(fp: IFileFingerprint, abs: string, text: string): IExtractedFile {
  switch (fp.language) {
    case 'python': return extractPythonFile(fp, abs, text);
    case 'go': return extractGoFile(fp, abs, text);
    case 'java': return extractJavaFile(fp, abs, text);
    case 'rust': return extractRustFile(fp, abs, text);
    case 'kotlin': return extractKotlinFile(fp, abs, text);
    case 'ruby': return extractRubyFile(fp, abs, text);
    case 'csharp': return extractCsharpFile(fp, abs, text);
    case 'elixir': return extractElixirFile(fp, abs, text);
    case 'php': return extractPhpFile(fp, abs, text);
    case 'dart': return extractDartFile(fp, abs, text);
    case 'swift': return extractSwiftFile(fp, abs, text);
    default: return extractTsFile(fp, abs, text);
  }
}

export interface IPackageDirIndex {
  readonly entries: ReadonlyArray<{ dir: string; name: string }>;
}

/** Package directories, most specific first. */
export function buildPackageDirIndex(packages: readonly IWorkspacePackage[]): IPackageDirIndex {
  const entries = [...packages]
    .map((p) => ({ dir: p.dir.replace(/\/+$/, ''), name: p.name }))
    .sort((a, b) => b.dir.length - a.dir.length || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  return { entries };
}

export function findOwningPackage(
  filePath: string,
  index: IPackageDirIndex,
): { name: string; dir: string } | undefined {
  for (const e of index.entries) {
    if (filePath === e.dir || filePath.startsWith(e.dir + '/')) return e;
  }
  return undefined;
}

/** Extract one file (from the bytes its fingerprint was computed from) and resolve its imports. */
export function extractContribution(
  read: IReadSourceFile,
  abs: string,
  resolverCtx: IImportResolverContext,
  packageDirIndex: IPackageDirIndex,
): IFileContribution {
  const fp = read.fingerprint;
  const extracted = extractByLanguage(fp, abs, read.text);
  const edges: IEdge[] = [...extracted.edges];
  const pkg = findOwningPackage(fp.path, packageDirIndex);
  if (pkg) {
    edges.push(buildGraphEdge(fp.nodeId, `package:${pkg.name}`, EdgeKind.BelongsToPackage, EXTRACT_TS_FILE_SOURCE));
  }
  const resolvedSpec = new Map<string, string | undefined>();
  for (const raw of extracted.rawImportSpecifiers) {
    const r = resolveImport(raw.specifier, abs, resolverCtx);
    resolvedSpec.set(raw.specifier, r.targetPath);
    edges.push(
      buildGraphEdge(fp.nodeId, importTargetId(r), EdgeKind.ImportsFile, EXTRACT_TS_FILE_SOURCE, {
        specifier: r.specifier,
        line: raw.line,
        importKind: raw.kind,
        resolutionKind: r.kind,
        // Type-only imports are erased at emit time; the merge keeps an edge
        // a value dependency when any occurrence is one.
        typeOnly: raw.isTypeOnly === true,
      }),
    );
  }
  return {
    fingerprint: fp,
    nodes: canonicalNodes([extracted.fileNode, ...extracted.symbolNodes]),
    edges,
    extracted,
    resolvedSpec,
  };
}

/**
 * The file's whole edge set: its own edges plus the stitched reference, call
 * and heritage edges, passed through the barrel re-export rewrite, merged by
 * the one occurrence rule. Two different statements can land on one edge id
 * (also after a rewrite); the merge settles them the same way in both
 * builders.
 */
export function completeContribution(
  c: IFileContribution,
  defaultExportNameByPath: ReadonlyMap<string, string | undefined>,
  rewrite: (edges: readonly IEdge[]) => readonly IEdge[],
): IEdge[] {
  const localNames = new Map<string, string>();
  for (const n of c.nodes) if (n.kind === NodeKind.Symbol) localNames.set(n.label, n.id);
  const stitched = stitchPerFileReferences({
    fileNodeId: c.fingerprint.nodeId,
    extracted: c.extracted,
    resolvedSpec: c.resolvedSpec,
    defaultExportNameByPath,
    localSymbolNamesInThisFile: localNames,
  });
  return canonicalEdges(rewrite([...c.edges, ...stitched]));
}

/** `symbol:<path>#…` / `file:<path>` → `<path>` (the file an entity belongs to). */
export function ownerPathOf(id: string): string | undefined {
  if (id.startsWith('file:')) return id.slice(5);
  if (id.startsWith('symbol:')) {
    const hash = id.indexOf('#', 7);
    return hash === -1 ? undefined : id.slice(7, hash);
  }
  return undefined;
}
