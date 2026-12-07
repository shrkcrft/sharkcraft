import {
  ContributionKind,
  inspectSharkcraft,
  buildProjectOverview,
  renderOverviewText,
  contextTuningBoostFor,
  expandKnowledgeEntriesCommands,
  expandPipelineCommands,
} from '@shrkcrft/inspector';
import { callerShellWord } from '@shrkcrft/shared';
import { buildContext } from '@shrkcrft/context';
import {
  findNextStep,
  formatPipelineCompact,
  formatPipelineFull,
  interpolatePipeline,
  renderPipelineScript,
  type IPipelineDefinition,
} from '@shrkcrft/pipelines';
import {
  flagBool,
  flagNumber,
  flagString,
  flagList,
  flagVars,
  resolveCwd,
  type ICommandHandler,
  type ParsedArgs,
} from '../command-registry.ts';
import { quoteIfUnprintable } from '@shrkcrft/shared';
import { asJson, header, kv } from '../output/format-output.ts';
import { writeRejectedEntriesNote } from '../output/rejected-entries-note.ts';
import { varArg } from './var-arg.ts';

export const pipelinesListCommand: ICommandHandler = {
  name: 'list',
  description: 'List available pipelines.',
  usage: 'shrk pipelines list [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const list = inspection.pipelineRegistry.list();
    // A pipeline its loader refused (no `description`, a duplicate id) is named
    // (round 12, 12.1) — it used to vanish from every surface.
    const note = { next: 'shrk packs contributions' };
    if (flagBool(args, 'json')) {
      process.stdout.write(
        asJson(
          list.map((p) => ({
            id: p.id,
            title: p.title,
            description: p.description,
            tags: p.tags ?? [],
            scope: p.scope ?? [],
            appliesWhen: p.appliesWhen ?? [],
            stepCount: p.steps.length,
          })),
        ) + '\n',
      );
      await writeRejectedEntriesNote(inspection, [ContributionKind.Pipeline], { ...note, json: true });
      return 0;
    }
    process.stdout.write(header(`Pipelines (${list.length})`));
    for (const p of list) process.stdout.write(formatPipelineCompact(p) + '\n');
    await writeRejectedEntriesNote(inspection, [ContributionKind.Pipeline], note);
    return 0;
  },
};

export const pipelinesGetCommand: ICommandHandler = {
  name: 'get',
  description: 'Show one pipeline by id.',
  usage: 'shrk pipelines get <id> [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines get <id>\n');
      return 2;
    }
    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }
    // Placeholders (`<gate:…>`, `<pm-run>`) are this repository's own commands, or named as not runnable.
    const shown = expandPipelineCommands(pipeline, inspection.workspace);
    if (flagBool(args, 'json')) {
      process.stdout.write(asJson(shown.nothingToRun.length > 0 ? { ...shown.pipeline, nothingToRun: shown.nothingToRun } : shown.pipeline) + '\n');
      return 0;
    }
    process.stdout.write(formatPipelineFull(shown.pipeline) + '\n');
    for (const n of shown.nothingToRun) process.stdout.write(`nothing to run — ${n}\n`);
    return 0;
  },
};

export const pipelinesContextCommand: ICommandHandler = {
  name: 'context',
  description:
    'Combine a pipeline with a task-specific context. Returns the pipeline + relevant rules/paths/templates for the task.',
  usage: 'shrk pipelines context <id> --task "<task>" [--max-tokens 3000] [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines context <id> --task "<task>"\n');
      return 2;
    }
    const task = flagString(args, 'task');
    if (!task) {
      process.stderr.write('Missing --task\n');
      return 2;
    }
    const maxTokens = flagNumber(args, 'max-tokens') ?? flagNumber(args, 'maxTokens') ?? 3000;
    const scope = flagList(args, 'scope');

    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }

    const overview = buildProjectOverview(inspection.workspace, inspection.config?.projectName);
    const ctxResult = buildContext(expandKnowledgeEntriesCommands(inspection.knowledgeEntries, inspection.workspace, { all: true }), {
      task,
      scope,
      maxTokens,
      projectOverview: renderOverviewText(overview),
      boostFor: contextTuningBoostFor(inspection, task),
    });

    const shown = expandPipelineCommands(pipeline, inspection.workspace, { all: true });
    if (flagBool(args, 'json')) {
      process.stdout.write(
        asJson({
          pipeline: shown.pipeline,
          ...(shown.nothingToRun.length > 0 ? { nothingToRun: shown.nothingToRun } : {}),
          context: ctxResult,
        }) + '\n',
      );
      return 0;
    }

    process.stdout.write(header(`Pipeline + context: ${pipeline.id}`));
    process.stdout.write(formatPipelineFull(shown.pipeline) + '\n');
    for (const n of shown.nothingToRun) process.stdout.write(`nothing to run — ${n}\n`);
    process.stdout.write('\n');
    process.stdout.write(header(`Task context: ${quoteIfUnprintable(task)}`));
    process.stdout.write(
      `tokens ≈ ${ctxResult.totalTokens} / ${ctxResult.maxTokens}, sections: ${ctxResult.sections.length}\n\n`,
    );
    process.stdout.write(ctxResult.body + '\n');
    return 0;
  },
};

export const pipelinesPlanCommand: ICommandHandler = {
  name: 'plan',
  description:
    'Describe what running the pipeline would do for the given task. Does not execute anything.',
  usage: 'shrk pipelines plan <id> --task "<task>" [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines plan <id> --task "<task>"\n');
      return 2;
    }
    const task = flagString(args, 'task') ?? '<task>';
    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }

    const shown = expandPipelineCommands(pipeline, inspection.workspace, { all: true });
    // One substitution path (`interpolatePipeline`): the task is one quoted word in a command. Every step is
    // listed, optional ones included.
    const interp = interpolatePipeline(shown.pipeline, {
      task,
      projectRoot: inspection.projectRoot,
      includeOptional: ['*'],
    });
    const interpolated = interp.steps.map((step) => ({
      id: step.id,
      type: step.type,
      description: step.description,
      required: step.required,
      humanReview: step.humanReview,
      enabledWhen: step.enabledWhen,
      instruction: step.instruction,
      mcpTools: step.mcpTools,
      cliCommands: step.cliCommands,
      references: step.references,
    }));
    const nothingToRun = [...shown.nothingToRun, ...interp.nothingToRun];

    if (flagBool(args, 'json')) {
      process.stdout.write(
        asJson({
          pipeline: { id: pipeline.id, title: pipeline.title, description: pipeline.description },
          task,
          steps: interpolated,
          ...(nothingToRun.length > 0 ? { nothingToRun } : {}),
        }) + '\n',
      );
      return 0;
    }

    // Caller text is printed on one line, its control characters escaped (a task cannot forge a `$` line).
    process.stdout.write(header(`Plan: ${pipeline.title} (task: ${quoteIfUnprintable(task)})`));
    for (let i = 0; i < interpolated.length; i += 1) {
      const step = interpolated[i]!;
      const req = step.required ? '' : ' (optional)';
      const review = step.humanReview ? ' — human review' : '';
      const when = step.enabledWhen ? ` — when ${step.enabledWhen}` : '';
      process.stdout.write(`\n${i + 1}. [${step.type}] ${step.id}${req}${review}${when}\n`);
      if (step.description) process.stdout.write(`     ${quoteIfUnprintable(step.description)}\n`);
      if (step.instruction) process.stdout.write(`     instruction: ${quoteIfUnprintable(step.instruction)}\n`);
      if (step.mcpTools.length) process.stdout.write(`     mcpTools: ${step.mcpTools.join(', ')}\n`);
      for (const c of step.cliCommands) process.stdout.write(`     $ ${c}\n`);
      if (step.references.length) {
        process.stdout.write(`     references: ${step.references.join(', ')}\n`);
      }
    }
    for (const n of nothingToRun) process.stdout.write(`nothing to run — ${n}\n`);
    process.stdout.write('\n');
    return 0;
  },
};

export const pipelinesScriptCommand: ICommandHandler = {
  name: 'script',
  description:
    'Render a copy-pasteable shell script for the pipeline. apply/write steps include a manual-confirm prompt.',
  usage:
    'shrk pipelines script <id> --task "<task>" [--var key=value ...] [--include-optional <stepId>] [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines script <id> --task "<task>"\n');
      return 2;
    }
    const task = flagString(args, 'task') ?? '<task>';
    const inputs = flagVars(args);
    const includeOptionalList = flagList(args, 'include-optional');

    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }
    // A "run this" surface: every command text is expanded, plain pack text is marked not-checked.
    const shown = expandPipelineCommands(pipeline, inspection.workspace, { all: true });
    const interp = interpolatePipeline(shown.pipeline, {
      task,
      projectRoot: inspection.projectRoot,
      inputs,
      includeOptional: includeOptionalList,
    });
    // A command this repository cannot run is named in a comment, never run or guessed.
    const script = renderPipelineScript(interp, [...shown.nothingToRun, ...interp.nothingToRun]);
    if (flagBool(args, 'json')) {
      process.stdout.write(asJson({ pipelineId: pipeline.id, task, script }) + '\n');
      return 0;
    }
    process.stdout.write(script + '\n');
    return 0;
  },
};

export const pipelinesNextCommand: ICommandHandler = {
  name: 'next',
  description:
    'Return the next non-skipped step in the pipeline. Useful for "what should I do now?".',
  usage:
    'shrk pipelines next <id> --task "<task>" [--var key=value ...] [--include-optional <stepId>] [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines next <id> --task "<task>"\n');
      return 2;
    }
    const task = flagString(args, 'task') ?? '<task>';
    const inputs = flagVars(args);
    const includeOptionalList = flagList(args, 'include-optional');

    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }
    const shownNext = expandPipelineCommands(pipeline, inspection.workspace, { all: true });
    const interp = interpolatePipeline(shownNext.pipeline, {
      task,
      projectRoot: inspection.projectRoot,
      inputs,
      includeOptional: includeOptionalList,
    });
    const next = findNextStep(interp);
    if (!next) {
      if (flagBool(args, 'json')) process.stdout.write('null\n');
      else process.stdout.write('(no remaining steps)\n');
      return 0;
    }
    // The step's commands that were left out are named, in JSON as in text.
    const nextNothing = [...shownNext.nothingToRun, ...interp.nothingToRun].filter(
      (l) => l.startsWith(`${next.id}:`) || l.startsWith(`${next.id} (`),
    );
    if (flagBool(args, 'json')) {
      process.stdout.write(asJson(nextNothing.length > 0 ? { ...next, nothingToRun: nextNothing } : next) + '\n');
      return 0;
    }
    process.stdout.write(`Next step: [${next.type}] ${next.id}${next.humanReview ? ' — HUMAN REVIEW' : ''}\n`);
    if (next.description) process.stdout.write(`  ${quoteIfUnprintable(next.description)}\n`);
    if (next.instruction) process.stdout.write(`  instruction: ${quoteIfUnprintable(next.instruction)}\n`);
    if (next.mcpTools.length) process.stdout.write(`  mcpTools: ${next.mcpTools.join(', ')}\n`);
    for (const c of next.cliCommands) process.stdout.write(`  $ ${c}\n`);
    for (const n of nextNothing) process.stdout.write(`  nothing to run — ${n}\n`);
    return 0;
  },
};

export const pipelinesVarsCommand: ICommandHandler = {
  name: 'vars',
  description:
    'Show the inputs a pipeline accepts (required/optional/defaults) plus optional steps.',
  usage: 'shrk [--cwd <dir>] pipelines vars <pipelineId> [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const id = args.positional[0];
    if (!id) {
      process.stderr.write('Usage: shrk pipelines vars <pipelineId>\n');
      return 2;
    }
    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const pipeline = inspection.pipelineRegistry.get(id);
    if (!pipeline) {
      process.stderr.write(`No pipeline with id "${id}".\n`);
      return 1;
    }
    const optionalSteps = (pipeline.steps ?? []).filter((s) => s.required === false);
    if (flagBool(args, 'json')) {
      process.stdout.write(
        asJson({
          id: pipeline.id,
          title: pipeline.title,
          inputs:
            pipeline.inputs?.map((v) => ({
              name: v.name,
              required: v.required ?? false,
              description: v.description ?? '',
              default: v.default,
              choices: v.choices ?? [],
            })) ?? [],
          optionalSteps: optionalSteps.map((s) => ({ id: s.id, description: s.description })),
        }) + '\n',
      );
      return 0;
    }
    process.stdout.write(header(`Pipeline inputs: ${pipeline.id}`));
    process.stdout.write(kv('title', pipeline.title) + '\n');
    process.stdout.write(kv('description', pipeline.description ?? '') + '\n\n');
    const inputs = pipeline.inputs ?? [];
    if (inputs.length === 0) {
      process.stdout.write('(no inputs)\n');
    }
    for (const v of inputs) {
      const tag = v.required ? '*required' : ' optional';
      process.stdout.write(`  ${tag}  ${v.name}\n`);
      if (v.description) process.stdout.write(`             ${v.description}\n`);
      if (v.default) process.stdout.write(`             default: ${v.default}\n`);
      if (v.choices?.length) {
        process.stdout.write(`             choices: ${v.choices.join(', ')}\n`);
      }
    }
    if (optionalSteps.length) {
      process.stdout.write('\nOptional steps (include with --include-optional):\n');
      for (const s of optionalSteps) {
        process.stdout.write(`  ${s.id}\n`);
        if (s.description) process.stdout.write(`    ${s.description}\n`);
      }
    }
    const sampleVars = inputs.map((v) => varArg(v.name, v.default)).join(' ');
    process.stdout.write(
      `\nExample:\n  $ shrk pipelines script ${callerShellWord(pipeline.id) ?? '"<id>"'} --task "<task>" ${sampleVars}\n`,
    );
    return 0;
  },
};
