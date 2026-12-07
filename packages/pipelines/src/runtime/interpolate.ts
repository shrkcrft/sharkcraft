import { quoteIfUnprintable } from '@shrkcrft/shared';
import type { IPipelineDefinition } from '../model/pipeline-definition.ts';
import type { IPipelineStep } from '../model/pipeline-step.ts';
import { substituteCommandPlaceholders } from './substitute-command-placeholders.ts';

export interface IInterpolatedStep {
  id: string;
  type: string;
  description?: string;
  instruction?: string;
  mcpTools: readonly string[];
  cliCommands: readonly string[];
  references: readonly string[];
  required: boolean;
  humanReview: boolean;
  enabledWhen?: string;
  /** True if this step was skipped because of enabledWhen and the user did not opt in. */
  skipped: boolean;
}

export interface IInterpolatedPipeline {
  id: string;
  title: string;
  description: string;
  task: string;
  inputs: Record<string, string>;
  steps: IInterpolatedStep[];
  /**
   * Commands left out because a caller value could not be put in them safely (`<step id>: <reason>: <command>`),
   * in the format of `expandPipelineCommands`' `nothingToRun`. Printers show both lists.
   */
  nothingToRun: string[];
}

export interface InterpolatePipelineOptions {
  task: string;
  projectRoot?: string;
  /** Named inputs passed by the agent / user. */
  inputs?: Record<string, string>;
  /** Set of optional step ids to include. Pass '*' to include all optional steps. */
  includeOptional?: readonly string[];
}

function applyPlaceholders(input: string, values: Record<string, string>): string {
  return input.replace(/<([a-zA-Z][a-zA-Z0-9_-]*)>/g, (whole, key) => {
    if (Object.prototype.hasOwnProperty.call(values, key)) return values[key]!;
    return whole;
  });
}

/**
 * Interpolate placeholders in the pipeline's CLI commands / instructions /
 * descriptions. Returns the resolved step list and a record of every value
 * used (for traceability).
 *
 * In a CLI command each value is one quoted shell word (`substituteCommandPlaceholders`): a value with a
 * line break or another control character, a placeholder in a word whose text the shell decides, or one in
 * command-name position leaves the command out, named in `nothingToRun`. A value equal to its own
 * placeholder (`<repo>` with no project root, `<task>` with no task) leaves the placeholder as written.
 * Descriptions and instructions are text: they get the values as given.
 *
 * Placeholders supported:
 *  - <task>          → options.task
 *  - <repo>          → options.projectRoot
 *  - <pipelineId>    → the pipeline id
 *  - <name>          → options.inputs.name etc.
 *
 * Optional steps (`required: false`) are dropped unless their id is listed in
 * `includeOptional` (or `*`). Steps with `enabledWhen` are dropped unless
 * `enabledWhen` is included in `includeOptional`.
 */
export function interpolatePipeline(
  pipeline: IPipelineDefinition,
  options: InterpolatePipelineOptions,
): IInterpolatedPipeline {
  // The caller's inputs cannot replace the values SharkCraft supplies itself: the task, the project root and
  // the pipeline id are written last.
  const values: Record<string, string> = {
    ...(options.inputs),
    task: options.task,
    repo: options.projectRoot ?? '<repo>',
    pipelineId: pipeline.id,
  };
  // The project root and the pipeline id come from SharkCraft, not from the caller: they may stand where a
  // caller value may not (`--cwd <repo>`).
  const trustedKeys = new Set(['repo', 'pipelineId']);
  // A value that is its own placeholder (`<task>` when no task was given) is not substituted into commands.
  const commandValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) if (v !== `<${k}>`) commandValues[k] = v;
  const nothingToRun: string[] = [];
  const includeAll = options.includeOptional?.includes('*') === true;
  const includeSet = new Set(options.includeOptional ?? []);

  function substituteCommands(step: IPipelineStep, skipped: boolean): string[] {
    const commands: string[] = [];
    for (const c of step.cliCommands ?? []) {
      const r = substituteCommandPlaceholders(c, commandValues, trustedKeys);
      if (r.ok) commands.push(r.command);
      // A skipped step is not printed: its refusals are not named either.
      else if (!skipped) nothingToRun.push(`${step.id}: not shown — ${r.reason}: ${quoteIfUnprintable(c)}`);
    }
    return commands;
  }

  function resolveStep(step: IPipelineStep): IInterpolatedStep {
    const requiredDefault = step.required !== false;
    let skipped = false;
    if (!requiredDefault && !includeAll && !includeSet.has(step.id)) {
      skipped = true;
    }
    if (step.enabledWhen && !includeAll && !includeSet.has(step.enabledWhen) && !includeSet.has(step.id)) {
      skipped = true;
    }
    const out: IInterpolatedStep = {
      id: step.id,
      type: step.type as string,
      required: requiredDefault,
      humanReview: step.humanReview === true,
      mcpTools: step.mcpTools ?? [],
      cliCommands: substituteCommands(step, skipped),
      references: step.references ?? [],
      skipped,
    };
    if (step.description !== undefined) out.description = applyPlaceholders(step.description, values);
    if (step.instruction !== undefined) out.instruction = applyPlaceholders(step.instruction, values);
    if (step.enabledWhen !== undefined) out.enabledWhen = step.enabledWhen;
    return out;
  }

  return {
    id: pipeline.id,
    title: pipeline.title,
    description: pipeline.description,
    task: options.task,
    inputs: values,
    steps: pipeline.steps.map(resolveStep),
    nothingToRun,
  };
}
