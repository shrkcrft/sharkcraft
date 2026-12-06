import { buildGraphImpactPayload, GraphQueryApi, GraphStore, loadGraphApiCached, type INode } from '@shrkcrft/graph';
import type { IToolDefinition } from '../server/tool-definition.ts';
import { FORMAT_INPUT_PROPERTY, formatObjectArrays } from '../server/columnar-format.ts';
import { dropDeleted, graphResultStaleness } from './graph-staleness.ts';

const NEXT = 'shrk graph index';

interface IImpactInput {
  target?: string;
  maxDepth?: number;
  limit?: number;
}

export const getGraphImpactTool: IToolDefinition = {
  name: 'get_graph_impact',
  description:
    'Compute the reverse closure (importers + transitive) for a file, symbol or package — the same walk as `shrk graph impact`. Returns direct and transitive dependents; each list display-capped by limit with the true totals. Read-only.',
  cliCommand: 'graph impact',
  inputSchema: {
    type: 'object',
    properties: {
      target: { type: 'string' },
      maxDepth: { type: 'number' },
      limit: { type: 'number' },
      ...FORMAT_INPUT_PROPERTY,
    },
    required: ['target'],
    additionalProperties: false,
  },
  handler(input, ctx) {
    const args = input as IImpactInput;
    const target = (args.target ?? '').trim();
    if (!target) {
      return {
        isError: true,
        error: { code: 'invalid-input', message: 'target is required' },
      };
    }
    const maxDepth = clamp(args.maxDepth, 1, 10, 5);
    const limit = clamp(args.limit, 1, 2000, 200);
    const store = new GraphStore(ctx.inspection.projectRoot);
    if (!store.exists()) {
      return {
        isError: true,
        error: {
          code: 'graph-missing',
          message: `Code-intelligence index is missing. Run '${NEXT}'.`,
          details: { nextCommand: NEXT },
        },
      };
    }
    const api = loadGraphApiCached(ctx.inspection.projectRoot) ?? GraphQueryApi.fromStore(ctx.inspection.projectRoot);
    const anchor = resolveAnchor(api, target);
    if (!anchor) {
      return {
        isError: true,
        error: {
          code: 'not-found',
          message: `No graph node matched "${target}".`,
          details: { target },
        },
      };
    }
    // THE reverse closure (graph query API), shared with the CLI: a package
    // anchor now reaches every dependent package, not only the direct ones.
    const { payload: impact } = buildGraphImpactPayload(api, anchor, { maxDepth, limit });
    // Targeted staleness over the blast-radius files: drop dependents whose
    // file was deleted (they can't break), flag those whose content changed —
    // so a stale index never misroutes which tests/files the agent trusts.
    const fresh = graphResultStaleness(api, ctx.inspection.projectRoot, [
      anchor.path,
      ...impact.directDependents.map((n) => n.path),
      ...impact.transitiveDependents.map((n) => n.path),
    ]);
    const data = {
      ...impact,
      directDependents: dropDeleted(impact.directDependents, fresh.deletedSet),
      transitiveDependents: dropDeleted(impact.transitiveDependents, fresh.deletedSet),
      ...(fresh.field ?? {}),
    };
    return { data: formatObjectArrays(data, input) };
  },
};

function resolveAnchor(api: GraphQueryApi, target: string): INode | undefined {
  const direct = api.neighbours(target);
  if (direct) return direct.node;
  if (target.startsWith('file:') || target.startsWith('symbol:') || target.startsWith('package:')) {
    return undefined;
  }
  const f = api.findFile(target);
  if (f) return f;
  const syms = api.findSymbol(target, { exact: true, limit: 1 });
  if (syms.length > 0) return syms[0];
  return undefined;
}




/** Clamp a numeric input; anything that is not a finite number (`"abc"`, NaN) takes the default. */
function clamp(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.max(lo, Math.min(hi, Math.floor(v)));
}
