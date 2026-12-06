import { expandGatePlaceholders } from '@shrkcrft/inspector';
import type { IToolDefinition } from '../server/tool-definition.ts';

export const getPresetTool: IToolDefinition = {
  name: 'get_preset',
  description:
    'Get one preset by id. Returns the full definition including includes, recommendedNextCommands, postInstallNotes, and safety notes.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    const id = String((input as { id?: unknown }).id ?? '');
    const preset = ctx.inspection.presetRegistry.get(id);
    if (!preset) return { isError: true, text: `No preset with id "${id}".` };
    // The field appears only where the preset declares it; reasons go to a sibling field.
    const next = preset.recommendedNextCommands
      ? expandGatePlaceholders(preset.recommendedNextCommands, ctx.inspection.workspace)
      : undefined;
    return {
      data: {
        ...preset,
        ...(next ? { recommendedNextCommands: next.entries } : {}),
        ...(next && next.nothingToRun.length > 0 ? { recommendedNextCommandsNothingToRun: next.nothingToRun } : {}),
        source: ctx.inspection.presetSources.get(id) ?? null,
      },
    };
  },
};
