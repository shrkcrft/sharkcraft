import { analyzeTestImpactSelectionReadOnly } from '@shrkcrft/graph';
import { testSelectionWorkspaceRoot } from '@shrkcrft/inspector';
import type { IToolDefinition } from '../server/tool-definition.ts';

export const getTestImpactTool: IToolDefinition = {
  name: 'get_test_impact',
  description:
    'Test impact for changed files: the specs the import graph reaches, the impacted and test projects, a verdict (pass | not-verified) and the coverage behind it. Answers from the cached generation and never refreshes or writes: a tree that is behind the index is NOT VERIFIED, with the command that fixes it. An empty selection with `complete` is a graph observation, not permission to skip verification. For a `pass` analysis it also returns the confirmable `selection`, the `attempt` (a computed path: its directory is NOT created here) and the `commands` that `shrk tests confirm` settles; run them yourself, SharkCraft runs nothing. A NOT VERIFIED analysis has none of these, and `selectionUnavailable` says whether it is conclusive or temporary. Read-only.',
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
    const result = analyzeTestImpactSelectionReadOnly(
      ctx.inspection,
      { files, ...(maxDepth !== undefined ? { maxDepth } : {}) },
      testSelectionWorkspaceRoot(ctx.cwd),
    );
    return {
      data: {
        ...result,
        // The index command is the remedy only when the index is the reason; a current index that gave a
        // not-verified answer (an input outside the graph, a depth limit, unclassified candidates) needs none.
        ...(result.index.state === 'current' || result.index.state === 'refreshed'
          ? {}
          : { nextCommand: result.index.state === 'stale' ? 'shrk graph index --changed' : 'shrk graph index' }),
      },
    };
  },
};
