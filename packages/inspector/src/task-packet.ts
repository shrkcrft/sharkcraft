import { buildContext, type IContextResult } from '@shrkcrft/context';
import { callerShellWord } from '@shrkcrft/shared';
import {
  aggregateActionHints,
  type IAggregatedActionHints,
  type IKnowledgeEntry,
} from '@shrkcrft/knowledge';
import type { IRule } from '@shrkcrft/rules';
// IPathConvention is a structural subtype of IKnowledgeEntry; we expose
// IKnowledgeEntry here so the ranker output can be reused without casts.
import type { ITemplateDefinition } from '@shrkcrft/templates';
import type { IPresetRecommendation } from '@shrkcrft/presets';
import { PipelineStepType, type IPipelineDefinition } from '@shrkcrft/pipelines';
import { commandSafetyLevel } from './command-safety-level.ts';
import { classifyQueryIntent, intentAdmitsSourceWrites, intentIsRepairOrDiagnosis } from './query-intent.ts';
import { rankAll, type IRankedItem } from './task-ranker.ts';
import { listSearchTuning } from './search-tuning-registry.ts';
import { contextTuningBoostFor } from './context-tuning.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';
import { buildProjectOverview, renderOverviewText } from './project-overview.ts';
import { expandKnowledgeEntriesCommands } from './expand-knowledge-entry-commands.ts';
import { resolveVerificationCommandSet } from './resolve-verification-commands.ts';

export interface ITaskPacketRecommendedPipeline {
  pipelineId: string;
  reason: string;
}

export interface ITaskPacketSuggestedGen {
  templateId: string;
  templateName: string;
  /** Concrete `shrk gen` command with placeholders for missing vars. */
  dryRunCommand: string;
  /** Concrete `shrk apply` command suggestion. */
  /** Absent when the template id cannot be printed as one shell word (the command writes). */
  applyCommand?: string;
  /** Variables this template requires. */
  requiredVariables: readonly string[];
}

export interface ITaskPacket {
  task: string;
  /** Compact project overview text (same shape as `shrk inspect`). */
  projectOverview: string;
  /** Detected profile tags. */
  detectedProfiles: readonly string[];
  /** Top preset recommendations (informational). */
  presetRecommendations: IPresetRecommendation[];
  /** Selected pipelines (max 3). */
  recommendedPipelines: ITaskPacketRecommendedPipeline[];
  /** Token-budgeted context (rules / paths / templates relevant to the task). */
  context: IContextResult;
  /** Rules that match the task (uncapped list, separate from the context body). */
  relevantRules: readonly IRule[];
  /** Paths that match (as knowledge entries with type "path"). */
  relevantPaths: readonly IKnowledgeEntry[];
  /** Templates that match. */
  relevantTemplates: readonly ITemplateDefinition[];
  /** Aggregated action hints across the relevant entries. */
  actionHints: IAggregatedActionHints;
  /** MCP tools recommended for this task. */
  recommendedMcpTools: readonly string[];
  /** CLI commands recommended for this task. */
  recommendedCliCommands: readonly string[];
  /** Things the agent must not do. */
  forbiddenActions: readonly string[];
  /** Commands that should be run after the change. */
  verificationCommands: readonly string[];
  /** Gates this repository has no command for, and why: "nothing to run", never an invented command. */
  verificationNothingToRun?: readonly string[];
  /** Commands the builder did not build or check (configured / pack text), with `not-checked`; they are also marked in `verificationCommands`. */
  verificationNotChecked?: readonly { readonly command: string; readonly check: string }[];
  /** Step ids that require human review (sourced from recommended pipelines). */
  humanReviewPoints: readonly string[];
  /** Rough token estimate for the packet body. */
  tokenEstimate: number;
  /**
   * Ranking explanations per kind (only filled when buildTaskPacket is called
   * with `explainRanking: true`).
   */
  rankingReasons?: {
    rules?: readonly { id: string; score: number; reasons: readonly string[] }[];
    paths?: readonly { id: string; score: number; reasons: readonly string[] }[];
    templates?: readonly { id: string; score: number; reasons: readonly string[] }[];
    pipelines?: readonly { id: string; score: number; reasons: readonly string[] }[];
    presets?: readonly { id: string; score: number; reasons: readonly string[] }[];
  };
  /**
   * If a template is an obvious fit, concrete `shrk gen` + `shrk apply`
   * commands. Variables that aren't extractable from the task stay as
   * placeholders so the agent doesn't hallucinate values.
   */
  suggestedGen?: ITaskPacketSuggestedGen;
}

export interface IBuildTaskPacketOptions {
  /** Optional max tokens for the embedded context. Default: 3500. */
  maxTokens?: number;
  /** Optional scope override forwarded to buildContext. */
  scope?: readonly string[];
  /** When true, include per-kind ranking reasons in the packet. */
  explainRanking?: boolean;
  /**
   * When true (default), apply tight caps to the packet — top-5 rules /
   * templates / paths and per-field caps on actionHints aggregates.
   *
   * When false, returns the full ranking + aggregated hints (older behavior).
   * Use this when an agent explicitly asks for an exhaustive packet via
   * `shrk task --full`.
   *
   * Tightening exists because the original benchmark called out token
   * overhead as half of why shrk was net-negative; the default packet should
   * be lean unless the caller opts in.
   */
  compact?: boolean;
}

/**
 * Per-field caps applied to the packet when `compact: true`.
 * Keeps the JSON small while still covering the highest-signal hits.
 */
const COMPACT_CAPS = {
  rules: 5,
  paths: 5,
  templates: 3,
  commands: 5,
  mcpTools: 5,
  forbiddenActions: 5,
  verificationCommands: 5,
  safetyNotes: 5,
  relatedTemplates: 5,
  relatedPathConventions: 5,
} as const;

function findPipelinesByTags(
  pipelines: readonly IPipelineDefinition[],
  ...tags: string[]
): IPipelineDefinition[] {
  return pipelines.filter((p) => p.tags?.some((t) => tags.includes(t.toLowerCase())));
}

function pickPipelines(
  pipelines: readonly IPipelineDefinition[],
  task: string,
): ITaskPacketRecommendedPipeline[] {
  const lower = task.toLowerCase();
  const out: ITaskPacketRecommendedPipeline[] = [];
  const featureLike = /\b(create|add|implement|generate|new|build)\b/.test(lower);
  const refactorLike = /\b(refactor|rewrite|migrate|extract)\b/.test(lower);
  const testLike = /\b(test|spec|coverage)\b/.test(lower);

  if (featureLike) {
    for (const p of findPipelinesByTags(pipelines, 'feature', 'generation')) {
      if (!out.some((o) => o.pipelineId === p.id)) {
        out.push({ pipelineId: p.id, reason: 'task looks like new feature work' });
      }
    }
  }
  if (refactorLike) {
    for (const p of findPipelinesByTags(pipelines, 'refactor', 'safe', 'generation')) {
      if (!out.some((o) => o.pipelineId === p.id)) {
        out.push({ pipelineId: p.id, reason: 'task looks like refactor work' });
      }
    }
  }
  if (testLike) {
    for (const p of findPipelinesByTags(pipelines, 'test')) {
      if (!out.some((o) => o.pipelineId === p.id)) {
        out.push({ pipelineId: p.id, reason: 'task mentions testing' });
      }
    }
  }
  // Fallback: context-only when nothing matched.
  if (out.length === 0) {
    for (const p of findPipelinesByTags(pipelines, 'context', 'safe')) {
      out.push({ pipelineId: p.id, reason: 'no obvious work type — start with context-only' });
    }
  }
  return out.slice(0, 3);
}

/**
 * Does following this pipeline write source? A `generation` tag, a step that
 * produces or applies a generation plan, a step whose CLI command writes source
 * (`commandSafetyLevel`, the classifier the recommender reads), or a step that
 * references a template. A diagnose / repair task is never offered one.
 */
function pipelineWritesSource(pipeline: IPipelineDefinition, templateIds: ReadonlySet<string>): boolean {
  if ((pipeline.tags ?? []).some((t) => t.toLowerCase() === 'generation')) return true;
  return pipeline.steps.some(
    (s) =>
      s.type === PipelineStepType.GenerationPlan ||
      s.type === PipelineStepType.ApplyPlan ||
      s.type === 'generate' ||
      (s.cliCommands ?? []).some((c) => commandSafetyLevel(c) === 'writes-source') ||
      (s.references ?? []).some((r) => templateIds.has(r)),
  );
}

/**
 * Build a deterministic, AI-ready bundle for a single task. Pure orchestration
 * over the existing inspector services — no AI calls, no writes.
 */
export function buildTaskPacket(
  inspection: ISharkcraftInspection,
  task: string,
  options: IBuildTaskPacketOptions = {},
): ITaskPacket {
  const maxTokens = options.maxTokens ?? 3500;
  const compact = options.compact !== false;
  const overview = buildProjectOverview(inspection.workspace, inspection.config?.projectName);
  const overviewText = renderOverviewText(overview);

  const contextBoost = contextTuningBoostFor(inspection, task);
  const contextResult = buildContext(expandKnowledgeEntriesCommands(inspection.knowledgeEntries, inspection.workspace, { all: true }), {
    task,
    maxTokens,
    ...(options.scope ? { scope: options.scope as string[] } : {}),
    projectOverview: overviewText,
    ...(contextBoost ? { boostFor: contextBoost } : {}),
  });

  // ── Deterministic ranker — replaces the old substring search ─────────
  // Compact mode requests top-5; full mode requests top-10 (the original).
  const rankN = compact ? 8 : 10;
  const tuning = listSearchTuning(inspection);
  const ranking = rankAll(inspection, task, rankN, tuning);
  const relevantRules = compact
    ? ranking.rules.slice(0, COMPACT_CAPS.rules).map((r) => r.item)
    : ranking.rules.map((r) => r.item);
  const relevantPaths = compact
    ? ranking.paths.slice(0, COMPACT_CAPS.paths).map((r) => r.item)
    : ranking.paths.map((r) => r.item);
  // THE query-intent classifier and eligibility rule the recommender reads
  // (spec 2.3, round 11 review R11-GAP-6): a diagnose / repair task ("fix the
  // broken build") is offered no create/scaffold pipeline, no template and no
  // source-writing command, and a suggested generation needs a CREATE query.
  // `recommend.scaffoldRequiresCreateIntent: false` opts out, as it does there.
  const intent = classifyQueryIntent(task);
  const scaffoldGate = inspection.config?.recommend?.scaffoldRequiresCreateIntent ?? true;
  const repairLike = scaffoldGate && intentIsRepairOrDiagnosis(intent);
  const templateIds = new Set(inspection.templates.map((t) => t.id));
  const eligiblePipeline = (id: string): boolean => {
    if (!repairLike) return true;
    const p = inspection.pipelineRegistry.get(id);
    return !p || !pipelineWritesSource(p, templateIds);
  };
  const relevantTemplates = repairLike
    ? []
    : compact
      ? ranking.templates.slice(0, COMPACT_CAPS.templates).map((r) => r.item)
      : ranking.templates.map((r) => r.item);

  // Aggregate hints from the *ranked* knowledge so unrelated entries don't
  // leak into the action-hints surface.
  const hintCorpus: IKnowledgeEntry[] = [
    ...ranking.rules.slice(0, 8).map((r) => r.item),
    ...inspection.knowledgeEntries.filter(
      (e) => e.priority === 'critical' || e.priority === 'high',
    ),
  ];
  // What is PRINTED has its placeholders expanded (one expansion path); the
  // verification resolver below reads the RAW text, because it expands it itself.
  const actionHintsRaw = aggregateActionHints(expandKnowledgeEntriesCommands(hintCorpus, inspection.workspace, { all: true }));
  const rawVerificationHints = aggregateActionHints(hintCorpus).verificationCommands;
  // Cap each per-field aggregate when compact. Aggregator already
  // priority-sorts entries, so the top-N kept here is the highest-signal
  // slice of each field. `requiresHumanReview` / `writePolicy` /
  // `preferredFlow` / `contributingEntries` are unchanged.
  const actionHints = compact
    ? {
        ...actionHintsRaw,
        commands: actionHintsRaw.commands.slice(0, COMPACT_CAPS.commands),
        mcpTools: actionHintsRaw.mcpTools.slice(0, COMPACT_CAPS.mcpTools),
        forbiddenActions: actionHintsRaw.forbiddenActions.slice(0, COMPACT_CAPS.forbiddenActions),
        verificationCommands: actionHintsRaw.verificationCommands.slice(0, COMPACT_CAPS.verificationCommands),
        safetyNotes: actionHintsRaw.safetyNotes.slice(0, COMPACT_CAPS.safetyNotes),
        relatedTemplates: actionHintsRaw.relatedTemplates.slice(0, COMPACT_CAPS.relatedTemplates),
        relatedPathConventions: actionHintsRaw.relatedPathConventions.slice(0, COMPACT_CAPS.relatedPathConventions),
      }
    : actionHintsRaw;

  // Pipelines: prefer ranker output, then verb fallback for context-only.
  const rankedPipelines = ranking.pipelines
    .filter((p) => eligiblePipeline(p.item.id))
    .slice(0, 3)
    .map((p) => ({
      pipelineId: p.item.id,
      reason: p.reasons.join('; ') || 'ranked match',
    }));
  const fallback =
    rankedPipelines.length > 0
      ? rankedPipelines
      : pickPipelines(inspection.pipelineRegistry.list(), task).filter((p) => eligiblePipeline(p.pipelineId));
  const recommendedPipelines = fallback;
  const humanReviewPoints: string[] = [];
  for (const r of recommendedPipelines) {
    const p = inspection.pipelineRegistry.get(r.pipelineId);
    if (!p) continue;
    for (const step of p.steps) {
      if (step.humanReview) humanReviewPoints.push(`${p.id}.${step.id}`);
    }
  }

  const presetRecommendations = ranking.presets.slice(0, 3).map((r) => ({
    preset: r.item,
    score: r.score,
    confidence: (r.score >= 15 ? 'high' : r.score >= 9 ? 'medium' : 'low') as
      | 'high'
      | 'medium'
      | 'low',
    reasons: r.reasons,
  }));

  // Verification commands: prefer the matched pipeline's declared gates, then
  // the config's trusted gate set, then the knowledge action-hint defaults —
  // so the packet tells the agent to run the gates the pack actually declares
  // (e.g. the repository's test / typecheck scripts) instead of a generic fallback.
  const verificationSet = resolveVerificationCommandSet(inspection, {
    pipelineIds: recommendedPipelines.map((p) => p.pipelineId),
    knowledgeDefaults: compact ? rawVerificationHints.slice(0, COMPACT_CAPS.verificationCommands) : rawVerificationHints,
  });
  const resolvedVerification = verificationSet.commands;
  const verificationCommands = compact
    ? resolvedVerification.slice(0, COMPACT_CAPS.verificationCommands)
    : resolvedVerification;

  const tokenEstimate =
    contextResult.totalTokens +
    Math.ceil(
      (actionHints.commands.length + actionHints.mcpTools.length + actionHints.verificationCommands.length) *
        4,
    );

  // Suggested generation command — only emitted when one template clearly
  // dominates the field AND the user's wording suggests creation work.
  let suggestedGen: ITaskPacketSuggestedGen | undefined;
  const top = ranking.templates[0];
  const runnerUp = ranking.templates[1];
  const createWork = scaffoldGate
    ? intentAdmitsSourceWrites(intent)
    : /\b(create|add|implement|generate|new|build)\b/i.test(task);
  if (top && createWork && (!runnerUp || top.score - runnerUp.score >= 4)) {
    const tpl = top.item;
    const required = (tpl.variables ?? [])
      .filter((v) => v.required)
      .map((v) => v.name);
    const varStr = required.map((n) => `--var ${n}=<${n}>`).join(' ');
    const namePlaceholder = '<name>';
    suggestedGen = {
      templateId: tpl.id,
      templateName: tpl.name,
      dryRunCommand:
        `shrk gen ${callerShellWord(tpl.id) ?? '"<id>"'} ${namePlaceholder}${varStr ? ' ' + varStr : ''} --dry-run --save-plan ./.sharkcraft/plans/${callerShellWord(tpl.id) ?? '"<id>"'}.json`,
      ...(callerShellWord(tpl.id)
        ? { applyCommand: `shrk apply ./.sharkcraft/plans/${callerShellWord(tpl.id)}.json --verify-signature  # human-approved only` }
        : {}),
      requiredVariables: required,
    };
  }

  function makeReasons<T extends { id: string }>(
    items: readonly IRankedItem<T>[],
  ): { id: string; score: number; reasons: readonly string[] }[] {
    return items.slice(0, 5).map((r) => ({
      id: r.item.id,
      score: r.score,
      reasons: r.reasons,
    }));
  }

  const rankingReasons = options.explainRanking
    ? {
        rules: makeReasons(ranking.rules),
        paths: makeReasons(ranking.paths),
        templates: makeReasons(ranking.templates),
        pipelines: makeReasons(ranking.pipelines),
        presets: makeReasons(ranking.presets),
      }
    : undefined;

  const packet: ITaskPacket = {
    task,
    projectOverview: overviewText,
    detectedProfiles: inspection.workspace.profiles,
    presetRecommendations,
    recommendedPipelines,
    context: contextResult,
    relevantRules,
    relevantPaths,
    relevantTemplates,
    actionHints,
    recommendedMcpTools: actionHints.mcpTools.map((t) => t.tool),
    recommendedCliCommands: actionHints.commands
      .map((c) => (typeof c === 'string' ? c : c.command))
      .filter((c) => !repairLike || commandSafetyLevel(c) !== 'writes-source'),
    forbiddenActions: actionHints.forbiddenActions,
    verificationCommands,
    humanReviewPoints,
    tokenEstimate,
  };
  if (verificationSet.nothingToRun.length > 0) packet.verificationNothingToRun = verificationSet.nothingToRun;
  const notChecked = verificationSet.entries.flatMap((e) => (e.check ? [{ command: e.command, check: e.check }] : []));
  if (notChecked.length > 0) packet.verificationNotChecked = notChecked;
  if (rankingReasons) packet.rankingReasons = rankingReasons;
  if (suggestedGen) packet.suggestedGen = suggestedGen;
  return packet;
}
