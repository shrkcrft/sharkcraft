import {
  buildKnowledgeStaleReport,
  buildScaffoldCoverageReport,
  buildSpecList,
  buildTaskPacket,
  buildTemplateDriftReport,
  buildUncertaintySummary,
  decomposeTask,
  entrypointBanner,
  inspectSharkcraft,
  lintKnowledge,
  renderScaffoldCoverageMarkdown,
  renderUncertaintyText,
  runDoctor,
  type ITaskPacket,
} from '@shrkcrft/inspector';
import { callerShellWord } from '@shrkcrft/shared';
import { SpecStatus } from '@shrkcrft/generator';
import { templateRemainderSummary } from '@shrkcrft/templates';
import {
  flagBool,
  flagNumber,
  flagList,
  resolveCwd,
  type ICommandHandler,
  type ParsedArgs,
} from '../command-registry.ts';
import { PositionalMode } from '../dispatch/positional-mode.ts';
import { asJson, header, kv } from '../output/format-output.ts';
import { buildTaskNextReport } from '../task-next/task-next-ranker.ts';

/**
 * Budget for the DEFAULT full human-text packet when no explicit `--max-tokens`
 * is set — large enough to hold every planned context section so orientation
 * isn't silently thinner than the sibling verbs. JSON/terse callers keep 3500.
 */
const WIDE_TASK_BUDGET = 100_000;

function compactTaskPacket(p: ITaskPacket): Record<string, unknown> {
  return {
    task: p.task,
    detectedProfiles: p.detectedProfiles,
    recommendedPipelines: p.recommendedPipelines,
    presetRecommendations: p.presetRecommendations.map((r) => ({
      id: r.preset.id,
      score: r.score,
      confidence: r.confidence,
    })),
    relevantRules: p.relevantRules.map((r) => ({ id: r.id, title: r.title })),
    relevantPaths: p.relevantPaths.map((r) => ({ id: r.id, title: r.title })),
    // A template's declared remainder rides on its row (R11-GAP-7).
    relevantTemplates: p.relevantTemplates.map((t) => ({ id: t.id, name: t.name, ...templateRemainderSummary(t) })),
    recommendedMcpTools: p.recommendedMcpTools,
    recommendedCliCommands: p.recommendedCliCommands,
    forbiddenActions: p.forbiddenActions,
    verificationCommands: p.verificationCommands,
    ...(p.verificationNothingToRun ? { verificationNothingToRun: p.verificationNothingToRun } : {}),
    ...(p.verificationNotChecked ? { verificationNotChecked: p.verificationNotChecked } : {}),
    humanReviewPoints: p.humanReviewPoints,
    tokenEstimate: p.tokenEstimate,
    contextTokens: p.context.totalTokens,
  };
}

/**
 * DX#1 — Minimal JSON shape for agent / skill consumption.
 *
 * The default `--json` emits the full packet (~18 keys). For planning
 * loops where the agent only reads rules / templates / verification
 * IDs / recommended commands, that's ~75% noise. The compact shape
 * below carries just the load-bearing fields. Agents that want the
 * full packet pass `--json` without `--compact`.
 *
 * The schema marker is intentionally distinct so consumers can tell
 * the two shapes apart at a glance.
 */
function minimalTaskPacket(p: ITaskPacket): Record<string, unknown> {
  return {
    schema: 'sharkcraft.task-packet/v1-compact',
    task: p.task,
    relevantRules: p.relevantRules.map((r) => ({
      id: r.id,
      title: r.title,
      ...(r.priority !== undefined ? { priority: r.priority } : {}),
    })),
    relevantTemplates: p.relevantTemplates.map((t) => ({
      id: t.id,
      name: t.name,
      ...(t.appliesWhen.length > 0 ? { appliesWhen: t.appliesWhen } : {}),
      ...templateRemainderSummary(t),
    })),
    verificationCommands: p.verificationCommands,
    ...(p.verificationNothingToRun ? { verificationNothingToRun: p.verificationNothingToRun } : {}),
    recommendedMcpTools: p.recommendedMcpTools,
    recommendedCliCommands: p.recommendedCliCommands,
  };
}

export const taskCommand: ICommandHandler = {
  name: 'task',
  // The positionals are the free-form task (`task "add a thing"`).
  positionals: PositionalMode.Free,
  subverbs: [
    {
      name: 'decompose',
      description: 'Decompose a task into ranked subtasks.',
      usage: 'shrk task decompose "<task>" [--json]',
      positionals: PositionalMode.Free,
    },
  ],
  description:
    'Build an AI-ready task packet: relevant context, action hints, recommended pipeline, templates, paths, verification commands. Defaults to a compact packet (top-5 rules / top-3 templates / 5 hints per field) to keep agent token cost low. Pass `--full` to get the unrestricted packet, or `--next` to skip the packet and survey the workspace for the highest-leverage next action.',
  usage:
    'shrk [--cwd <dir>] task "<task>" [--max-tokens 4000] [--scope x,y] [--explain-ranking] [--full] [--json]   OR   shrk task --next [--json]',
  async run(args: ParsedArgs): Promise<number> {
    const positional = args.positional;
    // `--next` short-circuits the packet build. Survey doctor / lint /
    // drift / stale, propose ONE highest-leverage action with the runnable
    // command. Pure ranker over existing JSON outputs.
    if (flagBool(args, 'next')) {
      const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
      // Warm before the stale report resolves any id (CLAUDE.md "Warm before you resolve").
      await (await import('../surface/cli-command-resolver.ts')).warmCliReferenceRegistries(inspection);
      const [doctorRes, staleRes, driftRes] = await Promise.all([
        runDoctor(inspection),
        Promise.resolve(buildKnowledgeStaleReport(inspection)),
        Promise.resolve(buildTemplateDriftReport(inspection, {})),
      ]);
      const knowledgeLint = lintKnowledge(inspection.knowledgeEntries, {});
      const categories: Record<string, number> = {};
      for (const f of knowledgeLint.findings) {
        categories[f.category] = (categories[f.category] ?? 0) + 1;
      }
      // Surface implementing-but-unverified specs to the ranker.
      const specSummaries = buildSpecList(resolveCwd(args)).entries;
      const implementingUnverified = specSummaries
        .filter((s) => s.status === SpecStatus.Implementing && !s.hasVerification)
        .map((s) => ({ id: s.id, title: s.title }));
      const report = buildTaskNextReport({
        doctor: doctorRes,
        stale: staleRes,
        drift: driftRes,
        knowledgeLint: { categories },
        specs: { implementingUnverified },
      });
      if (flagBool(args, 'json')) {
        process.stdout.write(asJson(report) + '\n');
        return 0;
      }
      process.stdout.write(header('Task — next highest-leverage action'));
      if (!report.nextAction) {
        process.stdout.write('  No outstanding work. ✓\n');
        return 0;
      }
      const a = report.nextAction;
      process.stdout.write(`  kind:       ${a.kind}\n`);
      process.stdout.write(`  command:    ${a.command}\n`);
      process.stdout.write(`  reason:     ${a.reason}\n`);
      process.stdout.write(`  resolves:   ${a.resolves}\n`);
      process.stdout.write(`  auto-apply: ${a.autoApplyEligible ? 'yes (mechanically safe)' : 'no (review needed)'}\n`);
      if (report.secondary.length > 0) {
        process.stdout.write('\nThen consider:\n');
        for (const s of report.secondary) {
          process.stdout.write(`  • ${s.command} — ${s.reason}\n`);
        }
      }
      return 0;
    }
    if (positional[0] === 'decompose') {
      const task = positional.slice(1).join(' ').trim();
      if (!task) {
        process.stderr.write('Usage: shrk task decompose "<task>"\n');
        return 2;
      }
      const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
      const d = decomposeTask(inspection, task);
      if (flagBool(args, 'json')) {
        process.stdout.write(asJson(d) + '\n');
        return 0;
      }
      process.stdout.write(header(`Decompose: ${task}`));
      process.stdout.write(kv('verb', d.verb) + '\n');
      process.stdout.write(kv('domain hints', d.domainHints.join(', ') || '(none)') + '\n');
      process.stdout.write('Subtasks:\n');
      for (const s of d.subtasks) process.stdout.write(`  ${s.id.padEnd(14)} (${s.riskLevel}) ${s.title}\n`);
      process.stdout.write('Templates: ' + d.suggestedTemplateIds.join(', ') + '\n');
      return 0;
    }
    const task = positional.join(' ').trim();
    if (!task) {
      process.stderr.write('Usage: shrk task "<task>"\n');
      return 2;
    }
    const inspection = await inspectSharkcraft({ cwd: resolveCwd(args) });
    const scope = flagList(args, 'scope');
    const explainRanking = flagBool(args, 'explain-ranking') || flagBool(args, 'json');
    // Orientation renders the full packet by default now (parity with why /
    // reuse / knowledge get / `shrk context`) so the agent's first read isn't
    // thinner than every adjacent command. `--summary`/`--brief` (or
    // `--commands-first`/`--actions-only`) opts back into the terse view.
    const wantsJson = flagBool(args, 'json');
    const terse =
      flagBool(args, 'summary') ||
      flagBool(args, 'brief') ||
      flagBool(args, 'commands-first') ||
      flagBool(args, 'actions-only');
    // Compact packet (5 rules / 3 templates / 5 hints per field) still backs the
    // default JSON shape and the terse text view; the full text view is uncapped.
    const compact = wantsJson
      ? !flagBool(args, 'full') && !flagBool(args, 'verbose')
      : terse;
    // Auto-widen the context budget for the default full human view so no rich
    // section is dropped purely to fit a tight budget; JSON/terse keep 3500.
    const wideView = !wantsJson && !terse;
    const maxTokens = flagNumber(args, 'max-tokens') ?? (wideView ? WIDE_TASK_BUDGET : 3500);
    const packet = buildTaskPacket(inspection, task, {
      maxTokens,
      ...(scope.length ? { scope } : {}),
      explainRanking,
      compact,
    });

    // Uncertainty summary always computed; coverage gaps when requested.
    const uncertainty = buildUncertaintySummary(packet);
    const showCoverageGaps = flagBool(args, 'show-coverage-gaps');
    const coverage = showCoverageGaps
      ? await buildScaffoldCoverageReport(inspection, { task })
      : null;

    if (flagBool(args, 'json')) {
      // DX#1 — `--compact` emits a minimal shape for agent / skill
      // consumption (~25% of the bytes). The full shape stays the
      // default so existing consumers don't break.
      if (flagBool(args, 'compact')) {
        process.stdout.write(asJson(minimalTaskPacket(packet)) + '\n');
        return 0;
      }
      process.stdout.write(
        asJson({
          ...compactTaskPacket(packet),
          context: packet.context,
          rankingReasons: packet.rankingReasons ?? null,
          suggestedGen: packet.suggestedGen ?? null,
          uncertainty,
          ...(coverage ? { coverage } : {}),
        }) + '\n',
      );
      return 0;
    }

    process.stdout.write(header(`Task packet: ${task}`));
    // Entrypoint banner so the operator sees this is the machine-json class.
    // The banner now carries the canonical-entrypoint pointer; the separate
    // NOTE has been folded into the banner to avoid spamming the output.
    process.stdout.write(`(${entrypointBanner('task')})\n\n`);
    process.stdout.write(kv('detected profiles', packet.detectedProfiles.join(', ') || '(none)') + '\n');
    process.stdout.write(
      kv('context tokens', `${packet.context.totalTokens} / ${packet.context.maxTokens}`) + '\n',
    );
    process.stdout.write(kv('total token est.', String(packet.tokenEstimate)) + '\n');

    // Commands-first summary at the top so the agent sees the action path
    // before the long context body. The full packet then prints by default;
    // `--commands-first`/`--actions-only`/`--summary` collapse to just the
    // commands + uncertainty footer.
    const commandsFirst = flagBool(args, 'commands-first');
    const actionsOnly = flagBool(args, 'actions-only');
    const summaryOnly = flagBool(args, 'summary') || flagBool(args, 'brief');
    if (packet.recommendedCliCommands.length > 0) {
      process.stdout.write('\nTop commands (command-first):\n');
      for (const c of packet.recommendedCliCommands.slice(0, 5)) {
        process.stdout.write(`  $ ${c}\n`);
      }
    }
    if (packet.suggestedGen) {
      process.stdout.write('\nSuggested generation:\n');
      process.stdout.write(`  $ ${packet.suggestedGen.dryRunCommand}\n`);
    }
    if (commandsFirst || actionsOnly || summaryOnly) {
      if (summaryOnly && !commandsFirst && !actionsOnly) {
        process.stdout.write(
          '\n(summary mode — omit --summary for the full packet, --json for machine output.)\n',
        );
      }
      // Render uncertainty and stop — caller asked for terse output.
      process.stdout.write('\n' + renderUncertaintyText(uncertainty) + '\n');
      return 0;
    }

    if (packet.recommendedPipelines.length) {
      process.stdout.write('\nRecommended pipelines:\n');
      for (const r of packet.recommendedPipelines) {
        process.stdout.write(`  • ${r.pipelineId} — ${r.reason}\n`);
      }
    }
    if (packet.presetRecommendations.length) {
      process.stdout.write('\nPreset recommendations (informational):\n');
      for (const r of packet.presetRecommendations) {
        process.stdout.write(
          `  • ${r.preset.id} (confidence=${r.confidence}, score=${r.score})\n`,
        );
      }
    }
    if (packet.relevantRules.length) {
      process.stdout.write('\nRelevant rules:\n');
      for (const r of packet.relevantRules.slice(0, 10)) {
        process.stdout.write(`  • ${r.id}  ${r.title}\n`);
      }
      if (packet.relevantRules.length > 10) {
        process.stdout.write(`  … (${packet.relevantRules.length - 10} more)\n`);
      }
    }
    if (packet.relevantPaths.length) {
      process.stdout.write('\nRelevant paths:\n');
      for (const p of packet.relevantPaths.slice(0, 6)) {
        process.stdout.write(`  • ${p.id}  ${p.title}\n`);
      }
    }
    if (packet.relevantTemplates.length) {
      process.stdout.write('\nRelevant templates:\n');
      for (const t of packet.relevantTemplates.slice(0, 6)) {
        process.stdout.write(`  • ${t.id}  ${t.name}\n`);
        const remainder = templateRemainderSummary(t);
        if (remainder.notScaffolded) process.stdout.write(`      not scaffolded: ${remainder.notScaffolded.join(', ')}\n`);
        if (remainder.manualSteps) process.stdout.write(`      manual steps: ${remainder.manualSteps.length}\n`);
      }
    }
    if (packet.suggestedGen) {
      process.stdout.write('\nSuggested generation (dry-run first):\n');
      process.stdout.write(`  $ ${packet.suggestedGen.dryRunCommand}\n`);
      if (packet.suggestedGen.applyCommand) process.stdout.write(`  $ ${packet.suggestedGen.applyCommand}\n`);
      if (packet.suggestedGen.requiredVariables.length) {
        process.stdout.write(
          `  required vars: ${packet.suggestedGen.requiredVariables.join(', ')} — fill in or run \`shrk templates vars ${callerShellWord(packet.suggestedGen.templateId) ?? '"<id>"'}\` first.\n`,
        );
      }
    }
    if (packet.recommendedCliCommands.length) {
      process.stdout.write('\nCLI commands:\n');
      for (const c of packet.recommendedCliCommands) process.stdout.write(`  $ ${c}\n`);
    }
    if (packet.recommendedMcpTools.length) {
      process.stdout.write('\nMCP tools:\n');
      for (const t of packet.recommendedMcpTools) process.stdout.write(`  • ${t}\n`);
    }
    if (packet.forbiddenActions.length) {
      process.stdout.write('\nForbidden actions:\n');
      for (const f of packet.forbiddenActions) process.stdout.write(`  • ${f}\n`);
    }
    if (packet.verificationCommands.length || packet.verificationNothingToRun?.length) {
      process.stdout.write('\nVerification commands:\n');
      for (const v of packet.verificationCommands) process.stdout.write(`  $ ${v}\n`);
      for (const n of packet.verificationNothingToRun ?? []) process.stdout.write(`  ${n}\n`);
    }
    if (packet.humanReviewPoints.length) {
      process.stdout.write('\nHuman-review checkpoints:\n');
      for (const h of packet.humanReviewPoints) process.stdout.write(`  • ${h}\n`);
    }
    if (packet.rankingReasons && flagBool(args, 'explain-ranking')) {
      process.stdout.write('\nRanking explanations:\n');
      for (const [label, items] of [
        ['pipelines', packet.rankingReasons.pipelines],
        ['templates', packet.rankingReasons.templates],
        ['presets', packet.rankingReasons.presets],
        ['rules', packet.rankingReasons.rules],
        ['paths', packet.rankingReasons.paths],
      ] as const) {
        if (!items?.length) continue;
        process.stdout.write(`  ${label}:\n`);
        for (const r of items) {
          process.stdout.write(`    [${r.score}] ${r.id} — ${r.reasons.join('; ')}\n`);
        }
      }
    }

    process.stdout.write('\nContext body (token-budgeted):\n');
    process.stdout.write(packet.context.body + '\n');

    // Uncertainty footer.
    process.stdout.write('\n' + renderUncertaintyText(uncertainty) + '\n');
    if (coverage) {
      process.stdout.write('\n');
      process.stdout.write(renderScaffoldCoverageMarkdown(coverage));
    }
    return 0;
  },
};
