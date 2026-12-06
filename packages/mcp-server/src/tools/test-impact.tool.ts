import { analyzeTestImpactReadOnly } from '@shrkcrft/graph';
import type { IToolDefinition } from '../server/tool-definition.ts';

export const getTestImpactTool: IToolDefinition = {
  name: 'get_test_impact',
  description:
    'Test impact for changed files: the specs the import graph reaches, the impacted and test projects, a verdict (pass | not-verified) and the coverage behind it. Answers from the cached generation and never refreshes or writes: a tree that is behind the index is NOT VERIFIED, with the command that fixes it. An empty selection with `complete` is a graph observation, not permission to skip verification. Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      files: { type: 'array', items: { type: 'string' } },
      maxDepth: { type: 'number' },
    },
    additionalProperties: false,
  },
  handler(input, ctx) {
    const files = Array.isArray(input['files'])
      ? (input['files'] as unknown[]).filter((f): f is string => typeof f === 'string')
      : [];
    const maxDepth =
      typeof input['maxDepth'] === 'number' && Number.isFinite(input['maxDepth']) ? (input['maxDepth'] as number) : undefined;
    const result = analyzeTestImpactReadOnly(ctx.inspection, {
      files,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
    });
    return {
      data: {
        ...result,
        ...(result.verdict === 'pass'
          ? {}
          : { nextCommand: result.index.state === 'stale' ? 'shrk graph index --changed' : 'shrk graph index' }),
      },
    };
  },
};
