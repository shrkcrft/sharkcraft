import type { IEdge } from '../schema/edge.ts';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { INode } from '../schema/node.ts';

/**
 * THE rule for several occurrences of one graph entity (one edge id, or one
 * symbol id) — used by the full build and the incremental refresh alike, so
 * which path built a graph never changes its content. It depends only on the
 * set of occurrences, never on their order.
 *
 * Distinctions that matter downstream are kept, not overwritten:
 *  - imports: the edge is a value (runtime) dependency when ANY occurrence is
 *    one, so a value import is never recorded type-only; the representative
 *    statement is the strongest runtime coupling (a value import before a
 *    type-only one; static, require, side-effect, then dynamic; then the
 *    earliest line), and every distinct specifier that resolved to the target
 *    is kept (`specifiers`, only when there is more than one), because the
 *    barrel re-export index looks targets up by specifier;
 *  - declarations: a name declared locally and exported (`const x …;
 *    export { x }`) is exported, with the declaration's kind and line;
 *  - references, calls and heritage: the earliest line, and every target the
 *    edge was stitched to before the barrel rewrite (`via`, when one differs);
 *  - everything else: the earliest line.
 */
export function mergeEdgeOccurrences(occurrences: readonly IEdge[]): IEdge {
  if (occurrences.length === 1) return occurrences[0]!;
  const kind = occurrences[0]!.kind;
  if (kind === EdgeKind.ImportsFile) return mergeImports(occurrences);
  if (kind === EdgeKind.DeclaresSymbol) return mergeDeclarations(occurrences);
  const rep = minBy(occurrences, (e) => [num(e.data?.['line']), stableData(e)]);
  if (!SYMBOL_TARGET_KINDS.has(kind)) return rep;
  // A reference edge keeps every target it was stitched to (`via`), so the
  // refresh can re-target it when a barrel chain changes.
  const stitched = new Set<string>();
  for (const e of occurrences) {
    const via = e.data?.['via'];
    if (Array.isArray(via)) for (const v of via) stitched.add(String(v));
    else stitched.add(e.to);
  }
  const { via: _drop, ...repData } = (rep.data ?? {}) as Record<string, unknown>;
  const list = [...stitched].sort(codeUnitCompare);
  const onlySelf = list.length === 1 && list[0] === rep.to;
  return { ...rep, data: { ...repData, ...(onlySelf ? {} : { via: list }) } };
}

const SYMBOL_TARGET_KINDS: ReadonlySet<string> = new Set([
  EdgeKind.CallsSymbol,
  EdgeKind.ReferencesSymbol,
  EdgeKind.ExtendsSymbol,
  EdgeKind.ImplementsSymbol,
]);

/** Merge occurrences of one symbol node by the declaration rule of {@link mergeEdgeOccurrences}. */
export function mergeSymbolNodeOccurrences(occurrences: readonly INode[]): INode {
  if (occurrences.length === 1) return occurrences[0]!;
  const rep = minBy(occurrences, (n) => [
    n.data?.['declKind'] === 'unknown' ? 1 : 0,
    n.line ?? Number.MAX_SAFE_INTEGER,
    stableNode(n),
  ]);
  const visibility = mostVisible(occurrences.map((n) => n.data?.['visibility']));
  return {
    ...rep,
    data: {
      ...(rep.data ?? {}),
      visibility,
      isExported: visibility === 'export' || visibility === 'default',
    },
  };
}

/** Group edges by id and merge each group (order-independent). */
export function canonicalEdges(edges: Iterable<IEdge>): IEdge[] {
  const byId = new Map<string, IEdge[]>();
  for (const e of edges) {
    const g = byId.get(e.id);
    if (g) g.push(e);
    else byId.set(e.id, [e]);
  }
  const out: IEdge[] = [];
  for (const g of byId.values()) out.push(mergeEdgeOccurrences(g));
  return out;
}

/** Group symbol nodes by id and merge each group; other nodes keep their last occurrence. */
export function canonicalNodes(nodes: Iterable<INode>): INode[] {
  const byId = new Map<string, INode[]>();
  for (const n of nodes) {
    const g = byId.get(n.id);
    if (g) g.push(n);
    else byId.set(n.id, [n]);
  }
  const out: INode[] = [];
  for (const g of byId.values()) out.push(g.length === 1 ? g[0]! : mergeSymbolNodeOccurrences(g));
  return out;
}

const IMPORT_KIND_RANK: Readonly<Record<string, number>> = {
  static: 0,
  require: 1,
  'side-effect': 2,
  dynamic: 3,
};

function mergeImports(occurrences: readonly IEdge[]): IEdge {
  const rep = minBy(occurrences, (e) => [
    e.data?.['typeOnly'] === true ? 1 : 0,
    IMPORT_KIND_RANK[String(e.data?.['importKind'])] ?? 9,
    num(e.data?.['line']),
    String(e.data?.['specifier'] ?? ''),
    stableData(e),
  ]);
  const typeOnly = occurrences.every((e) => e.data?.['typeOnly'] === true);
  const specs = new Set<string>();
  for (const e of occurrences) {
    const s = e.data?.['specifier'];
    if (typeof s === 'string') specs.add(s);
    const more = e.data?.['specifiers'];
    if (Array.isArray(more)) for (const m of more) if (typeof m === 'string') specs.add(m);
  }
  const { specifiers: _drop, ...repData } = (rep.data ?? {}) as Record<string, unknown>;
  const sorted = [...specs].sort(codeUnitCompare);
  return {
    ...rep,
    data: { ...repData, typeOnly, ...(sorted.length > 1 ? { specifiers: sorted } : {}) },
  };
}

function mergeDeclarations(occurrences: readonly IEdge[]): IEdge {
  const rep = minBy(occurrences, (e) => [
    e.data?.['declKind'] === 'unknown' ? 1 : 0,
    num(e.data?.['line']),
    stableData(e),
  ]);
  const visibility = mostVisible(occurrences.map((e) => e.data?.['visibility']));
  return { ...rep, data: { ...(rep.data ?? {}), visibility } };
}

const VISIBILITY_RANK: Readonly<Record<string, number>> = {
  default: 0,
  export: 1,
  're-export': 2,
  local: 3,
};

function mostVisible(values: readonly unknown[]): string {
  let best: string | undefined;
  for (const v of values) {
    if (typeof v !== 'string') continue;
    if (best === undefined || (VISIBILITY_RANK[v] ?? 9) < (VISIBILITY_RANK[best] ?? 9)) best = v;
    else if ((VISIBILITY_RANK[v] ?? 9) === (VISIBILITY_RANK[best] ?? 9) && v < best) best = v;
  }
  return best ?? 'local';
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : Number.MAX_SAFE_INTEGER;
}

function stableData(e: IEdge): string {
  return JSON.stringify(e.data ?? null) + '|' + e.source;
}

function stableNode(n: INode): string {
  return JSON.stringify(n);
}

type Key = ReadonlyArray<number | string>;

function minBy<T>(items: readonly T[], key: (t: T) => Key): T {
  let best = items[0]!;
  let bestKey = key(best);
  for (let i = 1; i < items.length; i += 1) {
    const k = key(items[i]!);
    if (compareKeys(k, bestKey) < 0) {
      best = items[i]!;
      bestKey = k;
    }
  }
  return best;
}

function compareKeys(a: Key, b: Key): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return codeUnitCompare(String(x), String(y));
  }
  return 0;
}

export function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
