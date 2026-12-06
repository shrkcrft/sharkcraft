import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { INode } from '../schema/node.ts';
import { NodeKind } from '../schema/node-kind.ts';
import type { IReExportIndex } from './re-export-index-model.ts';

export interface IReExport {
  name: string;
  /**
   * Original name in the target module for a renamed re-export
   * (`export { Orig as Exposed }` → `Orig`). `default` for
   * `export { default as Exposed }`. Absent when exposed === original.
   */
  localName?: string;
  star: boolean;
  /** `export * as ns from` — binds a module, not a declaration named `name`. */
  namespace?: boolean;
  specifier: string;
}

/**
 * What the barrel-chain follower reads. The array-backed source
 * ({@link buildReExportIndex}) and the incremental refresh's map-backed source
 * read the same graph content through {@link reExportFactsOfFile}, so the chain
 * resolution is one function whichever builder or query asks.
 */
export interface IReExportSource {
  hasSymbol(symbolId: string): boolean;
  defaultExportNameOf(file: string): string | undefined;
  /** The file's facts, or undefined when it has no imports or re-exports. */
  factsOf(file: string): IReExportFileFacts | undefined;
}

export interface IReExportFileFacts {
  /** Specifier → resolved target file (every specifier of every import edge to a file). */
  importTargets: ReadonlyMap<string, string>;
  /** Specifiers that resolved to an external package or an asset. */
  externalSpecs: ReadonlySet<string>;
  reExports: readonly IReExport[];
}

/**
 * One file's re-export facts from the edges it owns. Every specifier an import
 * edge carries maps to its target (`specifier`, plus `specifiers` when several
 * statements resolved to the same file), so a merged edge never hides the
 * specifier a re-export names.
 */
export function reExportFactsOfFile(ownedEdges: Iterable<IEdge>): IReExportFileFacts | undefined {
  let importTargets: Map<string, string> | undefined;
  let externalSpecs: Set<string> | undefined;
  let reExports: IReExport[] | undefined;
  for (const e of ownedEdges) {
    if (e.kind === EdgeKind.ImportsFile) {
      if (!e.from.startsWith('file:')) continue;
      for (const spec of specifiersOf(e)) {
        if (e.to.startsWith('external:') || e.to.startsWith('asset:')) {
          (externalSpecs ??= new Set()).add(spec);
          continue;
        }
        if (!e.to.startsWith('file:')) continue;
        importTargets ??= new Map();
        if (!importTargets.has(spec)) importTargets.set(spec, e.to.slice('file:'.length));
      }
    } else if (e.kind === EdgeKind.ReExportsSymbol) {
      if (!e.from.startsWith('file:')) continue;
      const name = e.data?.['name'];
      const specifier = e.data?.['specifier'];
      if (typeof name !== 'string' || typeof specifier !== 'string') continue;
      const localNameRaw = e.data?.['localName'];
      const localName = typeof localNameRaw === 'string' ? localNameRaw : undefined;
      (reExports ??= []).push({
        name,
        ...(localName ? { localName } : {}),
        star: e.data?.['star'] === true,
        ...(e.data?.['namespace'] === true ? { namespace: true } : {}),
        specifier,
      });
    }
  }
  if (!importTargets && !externalSpecs && !reExports) return undefined;
  // Deterministic order: the chain follower tries re-exports in order.
  reExports?.sort(compareReExports);
  return {
    importTargets: importTargets ?? new Map(),
    externalSpecs: externalSpecs ?? new Set(),
    reExports: reExports ?? [],
  };
}

function specifiersOf(e: IEdge): string[] {
  const out: string[] = [];
  const spec = e.data?.['specifier'];
  if (typeof spec === 'string') out.push(spec);
  const more = e.data?.['specifiers'];
  if (Array.isArray(more)) for (const m of more) if (typeof m === 'string' && m !== spec) out.push(m);
  return out;
}

/**
 * Named re-exports before `export *` (an explicit export shadows a star
 * export, as in TypeScript), then by specifier and name — one order whichever
 * builder wrote the edges or however the store sorted them.
 */
function compareReExports(a: IReExport, b: IReExport): number {
  const ka = `${a.star ? 1 : 0}\0${a.specifier}\0${a.name}\0${a.localName ?? ''}\0${a.namespace ? 1 : 0}`;
  const kb = `${b.star ? 1 : 0}\0${b.specifier}\0${b.name}\0${b.localName ?? ''}\0${b.namespace ? 1 : 0}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Build the barrel re-export index over `(nodes, edges)` — the ONE transitive
 * barrel-chain follower, shared by the reference rewriter, the public-surface
 * walk and the query API.
 */
export function buildReExportIndex(nodes: readonly INode[], edges: readonly IEdge[]): IReExportIndex {
  const symbolIds = new Set<string>();
  const defaultExportNameByPath = new Map<string, string>();
  for (const n of nodes) {
    if (n.kind === NodeKind.Symbol) symbolIds.add(n.id);
    else if (n.kind === NodeKind.File && typeof n.path === 'string') {
      const dflt = n.data?.['defaultExportName'];
      if (typeof dflt === 'string') defaultExportNameByPath.set(n.path, dflt);
    }
  }
  const ownedByFile = new Map<string, IEdge[]>();
  for (const e of edges) {
    if (e.kind !== EdgeKind.ImportsFile && e.kind !== EdgeKind.ReExportsSymbol) continue;
    if (!e.from.startsWith('file:')) continue;
    const from = e.from.slice('file:'.length);
    const arr = ownedByFile.get(from);
    if (arr) arr.push(e);
    else ownedByFile.set(from, [e]);
  }
  const facts = new Map<string, IReExportFileFacts | undefined>();
  return createReExportIndex({
    hasSymbol: (id) => symbolIds.has(id),
    defaultExportNameOf: (file) => defaultExportNameByPath.get(file),
    factsOf: (file) => {
      if (!facts.has(file)) facts.set(file, reExportFactsOfFile(ownedByFile.get(file) ?? []));
      return facts.get(file);
    },
  });
}

/** The chain follower over any {@link IReExportSource}. */
export function createReExportIndex(source: IReExportSource): IReExportIndex {
  const memo = new Map<string, string | undefined>();
  const resolve = (
    file: string,
    name: string,
    visited: Set<string>,
    trail: string[] | undefined,
    deadEnds?: { file: string; specifier: string }[],
  ): string | undefined => {
    let resolveName = name;
    if (resolveName === 'default') {
      // `export { default as X } from './x'` / a default import of a barrel:
      // map the placeholder to the file's real default-export name.
      const dflt = source.defaultExportNameOf(file);
      if (dflt) resolveName = dflt;
    }
    const key = `${file}#${resolveName}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    const direct = `symbol:${file}#${resolveName}`;
    if (source.hasSymbol(direct)) return direct;
    const facts = source.factsOf(file);
    if (!facts || facts.reExports.length === 0) return undefined;
    for (const re of facts.reExports) {
      // `export * as ns from` binds a module object, not a declaration named
      // `ns` in the target — never chase it as a symbol.
      if (re.namespace === true) continue;
      if (!re.star && re.name !== resolveName) continue;
      const targetPath = facts.importTargets.get(re.specifier);
      if (!targetPath) {
        deadEnds?.push({ file, specifier: re.specifier });
        continue;
      }
      // A star re-export forwards the requested name unchanged; a renamed
      // re-export forwards the ORIGINAL name in the target module.
      const nextName = re.star ? resolveName : (re.localName ?? re.name);
      trail?.push(file);
      const r = resolve(targetPath, nextName, visited, trail, deadEnds);
      if (r) return r;
      trail?.pop();
    }
    return undefined;
  };

  return {
    hasSymbol: (symbolId) => source.hasSymbol(symbolId),
    reExportsOf: (file) => source.factsOf(file)?.reExports ?? [],
    targetOf: (file, specifier) => source.factsOf(file)?.importTargets.get(specifier),
    isExternalTarget: (file, specifier) => source.factsOf(file)?.externalSpecs.has(specifier) === true,
    defaultExportNameOf: (file) => source.defaultExportNameOf(file),
    // The index is immutable once built: a (file, name) resolution is memoized
    // (thousands of consumers resolve the same barrel names).
    resolveName: (file, name) => {
      const key = `${file}#${name}`;
      if (memo.has(key)) return memo.get(key);
      const r = resolve(file, name, new Set(), undefined);
      memo.set(key, r);
      return r;
    },
    resolveTrace: (file, name) => {
      const trail: string[] = [];
      const symbolId = resolve(file, name, new Set(), trail);
      return symbolId ? { symbolId, via: trail } : undefined;
    },
    deadEndsOf: (file, name) => {
      const deadEnds: { file: string; specifier: string }[] = [];
      return resolve(file, name, new Set(), undefined, deadEnds) === undefined ? deadEnds : [];
    },
  };
}
