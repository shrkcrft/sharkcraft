import { analyzeGraphImpact, type IGraphImpactInput } from '@shrkcrft/impact-engine';
import { createGateCommandResolver } from '@shrkcrft/inspector';
import type { IToolDefinition } from '../server/tool-definition.ts';
import { FORMAT_INPUT_PROPERTY, formatObjectArrays } from '../server/columnar-format.ts';

interface IInput {
  files?: readonly string[];
  symbol?: string;
  gitref?: string;
  maxDepth?: number;
  limit?: number;
}

export const getGraphImpactAnalysisTool: IToolDefinition = {
  name: 'get_graph_impact_analysis',
  description:
    'Rich graph-backed change analysis (schema sharkcraft.graph-impact-analysis/v4). Inputs: file list OR symbol OR git ref. Returns affected symbols/files/packages/rules/templates/tests/risk + recommended validation commands. Read-only (writes nothing); spawns `git` (argv, no shell).',
  cliCommand: 'graph impact',
  inputSchema: {
    type: 'object',
    properties: {
      files: { type: 'array', items: { type: 'string' } },
      symbol: { type: 'string' },
      gitref: { type: 'string' },
      maxDepth: { type: 'number' },
      limit: { type: 'number' },
      ...FORMAT_INPUT_PROPERTY,
    },
    additionalProperties: false,
  },
  handler(input, ctx) {
    const args = input as IInput;
    let resolved: IGraphImpactInput | undefined;
    if (args.files && args.files.length > 0) resolved = { kind: 'files', files: args.files };
    else if (args.symbol) resolved = { kind: 'symbol', symbolId: args.symbol };
    else if (args.gitref) resolved = { kind: 'gitref', ref: args.gitref };
    if (!resolved) {
      return {
        isError: true,
        error: { code: 'invalid-input', message: 'One of `files`, `symbol`, or `gitref` is required.' },
      };
    }
    const analysis = analyzeGraphImpact(resolved, {
      projectRoot: ctx.inspection.projectRoot,
      limit: clamp(args.limit, 1, 2000, 200),
      maxDepth: clamp(args.maxDepth, 1, 10, 5),
      gateCommand: createGateCommandResolver(ctx.inspection.workspace),
    });
    return { data: formatObjectArrays(analysis, input) };
  },
};

/** Clamp a numeric input; anything that is not a finite number (`"abc"`, NaN) takes the default. */
function clamp(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.max(lo, Math.min(hi, Math.floor(v)));
}
