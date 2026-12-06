import type { INode } from '../schema/node.ts';
import type { GraphQueryApi } from './query-api.ts';
import type { IReverseClosure } from './reverse-closure-model.ts';

/** `graph impact` (CLI) and `get_graph_impact` (MCP): v2 — the walk is never cut; lists are display-capped. */
export const GRAPH_IMPACT_SCHEMA = 'sharkcraft.graph-impact/v2' as const;

export interface IGraphImpactNode {
  id: string;
  kind: string;
  label: string;
  path?: string;
  line?: number;
  distance: number;
}

export interface IGraphImpactPayload {
  schema: typeof GRAPH_IMPACT_SCHEMA;
  anchor: Omit<IGraphImpactNode, 'distance'>;
  maxDepth: number;
  /** The display cap per list; 0 = unbounded. */
  limit: number;
  /** A displayed list was capped (`totalDirect` / `totalTransitive` are the true counts). */
  truncated: boolean;
  /** `maxDepth` stopped the walk while dependents remained beyond it. */
  depthLimited: boolean;
  directDependents: IGraphImpactNode[];
  transitiveDependents: IGraphImpactNode[];
  totalDirect: number;
  totalTransitive: number;
  /** Every node the walk reached (roots excluded). */
  totalReached: number;
}

/**
 * The one `graph impact` answer, shared by the CLI and the MCP tool: the
 * graph query API's reverse closure from one anchor, then display caps.
 */
export function buildGraphImpactPayload(
  api: GraphQueryApi,
  anchor: INode,
  opts: { maxDepth: number; limit: number },
): { payload: IGraphImpactPayload; closure: IReverseClosure } {
  const closure = api.reverseClosure([anchor], { maxDepth: opts.maxDepth });
  const summarise = (id: string): IGraphImpactNode => {
    const n = api.neighbours(id)!.node;
    return {
      id: n.id,
      kind: n.kind,
      label: n.label,
      ...(n.path ? { path: n.path } : {}),
      ...(n.line ? { line: n.line } : {}),
      distance: closure.reached.get(id)!.distance,
    };
  };
  const direct = closure.layers[0] ?? [];
  const transitive = closure.layers.slice(1).flat();
  // Infinity (or 0 / negative from `--limit 0`) is unbounded; NaN, a missing
  // or a non-numeric limit is not a request for everything — the default cap.
  const cap =
    typeof opts.limit !== 'number' || Number.isNaN(opts.limit)
      ? 200
      : opts.limit > 0
        ? opts.limit
        : Number.POSITIVE_INFINITY;
  const { distance: _d, ...anchorSummary } = { ...summariseNode(anchor), distance: 0 };
  return {
    closure,
    payload: {
      schema: GRAPH_IMPACT_SCHEMA,
      anchor: anchorSummary,
      maxDepth: opts.maxDepth,
      limit: Number.isFinite(cap) ? cap : 0,
      truncated: direct.length > cap || transitive.length > cap,
      depthLimited: closure.depthLimited,
      directDependents: direct.slice(0, cap).map(summarise),
      transitiveDependents: transitive.slice(0, cap).map(summarise),
      totalDirect: direct.length,
      totalTransitive: transitive.length,
      totalReached: closure.reached.size,
    },
  };
}

function summariseNode(n: INode): Omit<IGraphImpactNode, 'distance'> {
  return {
    id: n.id,
    kind: n.kind,
    label: n.label,
    ...(n.path ? { path: n.path } : {}),
    ...(n.line ? { line: n.line } : {}),
  };
}
