import type { IToolDefinition } from '../server/tool-definition.ts';
import { expandPipelineCommands } from '@shrkcrft/inspector';
import { formatPipelineFull } from '@shrkcrft/pipelines';

export const getPipelineTool: IToolDefinition = {
  name: 'get_pipeline',
  description: 'Get one pipeline by id with all steps + inputs + notes.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    const p = ctx.inspection.pipelineRegistry.get(String(input.id ?? ''));
    if (!p) return { isError: true, text: `No pipeline with id "${input.id}".` };
    const shown = expandPipelineCommands(p, ctx.inspection.workspace);
    return {
      data: shown.nothingToRun.length > 0 ? { ...shown.pipeline, nothingToRun: shown.nothingToRun } : shown.pipeline,
      text: [formatPipelineFull(shown.pipeline), ...shown.nothingToRun.map((n) => `nothing to run — ${n}`)].join('\n'),
    };
  },
};
