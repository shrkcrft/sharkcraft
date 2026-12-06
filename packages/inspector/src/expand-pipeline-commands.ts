import type { IPipelineDefinition } from '@shrkcrft/pipelines';
import { expandTokenCommands } from './expand-token-commands.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';

/**
 * A copy of the pipeline whose step `cliCommands` carry no placeholder: every
 * `<gate:…>` / `<pm-run>` / `<pm>` text is the repository's own command
 * (`expandConfiguredCommand`), or is left out and named in `nothingToRun`
 * (`<step id>: <reason>`). Printers call this before they render a pipeline.
 */
export function expandPipelineCommands(
  pipeline: IPipelineDefinition,
  ws: IWorkspaceCommandContext | undefined,
  options: { readonly all?: boolean } = {},
): { readonly pipeline: IPipelineDefinition; readonly nothingToRun: string[] } {
  const nothingToRun: string[] = [];
  const steps = pipeline.steps.map((step) => {
    if (!step.cliCommands || step.cliCommands.length === 0) return step;
    const r = expandTokenCommands(step.cliCommands, ws, options);
    for (const line of r.nothingToRun) {
      // `<what>: nothing to run — <reason>` becomes `<step> (<what>): <reason>`, so the words appear once.
      const m = /^(.*?): nothing to run — (.*)$/s.exec(line);
      nothingToRun.push(m ? `${step.id} (${m[1]}): ${m[2]}` : `${step.id}: ${line}`);
    }
    return { ...step, cliCommands: r.commands };
  });
  return { pipeline: { ...pipeline, steps }, nothingToRun };
}
