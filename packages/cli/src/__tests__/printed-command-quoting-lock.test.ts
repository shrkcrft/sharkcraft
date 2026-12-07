import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * alpha.33: text a caller (an MCP client or a CLI user) or the repository
 * (a path, a name) supplies must not reach a printed `shrk ...` command raw.
 * A line-based scan of `packages/*\/src` finds every `shrk <verb>` string that
 * interpolates (`${...}`) or concatenates (`' + x`) a non-literal. Each such
 * interpolation either goes through `callerShellWord(` / `quotePosixArg(` /
 * `renderPosixCommand(`, or is listed below with the reason it is safe. A new
 * unreviewed interpolation fails here, and so does a listed entry whose line is
 * gone (a stale allowlist hides nothing).
 *
 * What the scan cannot see (it is a heuristic, not a proof):
 * - indirection: a command built in one place from a variable and printed in
 *   another, or a string assembled in several statements;
 * - an aliased or re-exported helper (only the three names above count);
 * - a template literal that spans lines (only the line holding `shrk <verb>`
 *   and what follows it is read), and `shrk` in a string that does not read
 *   `shrk <lowercase letter or dash>`;
 * - a listed expression is allowed for the whole file: a second, different use
 *   of the same name in that file is not re-reviewed.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..');

const BOUND = 'bound to a callerShellWord / quotePosixArg result (or to a helper that calls one) where the variable is defined';
const REGISTRY_ID = 'an id or name read from a loaded registry or definition (rule, template, recipe, bundle, preset, spec, construct, command, pack ...), validated by the lookup that produced it; not text typed in this call';
const SESSION_ID = 'a dev-session id: the tool generates it and the session directory is looked up by it before the command is printed';
const SLUG = 'a slug the tool generated from text with its own slug function (only letters, digits, dot and dash survive)';
const CONSTANT = 'a constant, an enum value, a flag-set string or a number';
const PROSE = 'diagnostic, usage or label text, or a status line that echoes the user own input: not a command the reader is told to run';

interface IAllowed {
  readonly file: string;
  readonly expr: string;
  readonly reason: string;
}

const ALLOWED: readonly IAllowed[] = [
  { file: "packages/cli/src/commands/apply.command.ts", expr: "draftWord", reason: BOUND },
  { file: "packages/cli/src/commands/apply.command.ts", expr: "targetWord", reason: BOUND },
  { file: "packages/cli/src/commands/baseline.command.ts", expr: "rule.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/baseline.command.ts", expr: "o.rule.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/bundle.command.ts", expr: "bundle.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/bundle.command.ts", expr: "shellEscape(planFile)", reason: BOUND },
  { file: "packages/cli/src/commands/bundle.command.ts", expr: "shellEscape(name)", reason: BOUND },
  { file: "packages/cli/src/commands/changelog.command.ts", expr: "scope", reason: PROSE },
  { file: "packages/cli/src/commands/changes.command.ts", expr: "CHANGES_FLAGS", reason: CONSTANT },
  { file: "packages/cli/src/commands/ci.command.ts", expr: "target", reason: CONSTANT },
  { file: "packages/cli/src/commands/ci.command.ts", expr: "flagBool(args, 'quickstart') ? '--quickstart ' : ''", reason: CONSTANT },
  { file: "packages/cli/src/commands/commands.command.ts", expr: "Object.values(CommandSurface).join('|')", reason: CONSTANT },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "verbs.join(' ')", reason: CONSTANT },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "verb", reason: PROSE },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "subs.join(' ')", reason: CONSTANT },
  { file: "packages/cli/src/commands/compress.command.ts", expr: "result.ccrKey", reason: CONSTANT },
  { file: "packages/cli/src/commands/delegate.command.ts", expr: "result.diffCcrKey", reason: CONSTANT },
  { file: "packages/cli/src/commands/delegate.command.ts", expr: "taskWord", reason: BOUND },
  { file: "packages/cli/src/commands/delegate.command.ts", expr: "r.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "id", reason: SESSION_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "packet.suggestedGen.templateId", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "load.id", reason: SESSION_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "sessionId", reason: SESSION_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "template.id", reason: SESSION_ID },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "plansRel", reason: CONSTANT },
  { file: "packages/cli/src/commands/export.command.ts", expr: "format", reason: CONSTANT },
  { file: "packages/cli/src/commands/export.command.ts", expr: "ALL_EXPORT_FORMATS.join(', ')", reason: CONSTANT },
  { file: "packages/cli/src/commands/feedback-dispatch.command.ts", expr: "closest", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/gates.command.ts", expr: "all.length", reason: CONSTANT },
  { file: "packages/cli/src/commands/gates.command.ts", expr: "prep.value.rules.length", reason: CONSTANT },
  { file: "packages/cli/src/commands/gen.command.ts", expr: "template.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/gen.command.ts", expr: "sampleVars", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/generated.command.ts", expr: "rule.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "subverb", reason: PROSE },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "extra", reason: PROSE },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "IMPORTER_MODES.join(', ')", reason: CONSTANT },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "sym.label", reason: PROSE },
  { file: "packages/cli/src/commands/graph.command.ts", expr: "id", reason: PROSE },
  { file: "packages/cli/src/commands/graph.command.ts", expr: "sub", reason: PROSE },
  { file: "packages/cli/src/commands/help.command.ts", expr: "near", reason: PROSE },
  { file: "packages/cli/src/commands/import.command.ts", expr: "KNOWN_FORMATS.join(', ')", reason: CONSTANT },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "idWord", reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "name", reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "flags ? ' ' + flags : ''", reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "planWord", reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "flags : ''} --dry-run --save-plan ${planWord}`", reason: BOUND },
  { file: "packages/cli/src/commands/init.command.ts", expr: "decision.source", reason: PROSE },
  { file: "packages/cli/src/commands/init.command.ts", expr: "decision.reason", reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.file", reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.line", reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.kind", reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.id.replace(/[^a-zA-Z0-9]/g, '_')", reason: SLUG },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "body", reason: PROSE },
  { file: "packages/cli/src/commands/migrate.command.ts", expr: "sub", reason: PROSE },
  { file: "packages/cli/src/commands/pack-author.command.ts", expr: "id.replace(/[^a-z0-9.-]/gi, '-').toLowerCase()", reason: SLUG },
  { file: "packages/cli/src/commands/pack-author.command.ts", expr: "slug", reason: SLUG },
  { file: "packages/cli/src/commands/packs.command.ts", expr: "p.packageName", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/packs.command.ts", expr: "inputWord", reason: BOUND },
  { file: "packages/cli/src/commands/pipelines.command.ts", expr: "pipeline.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/pipelines.command.ts", expr: "sampleVars", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/presets.command.ts", expr: "idWord", reason: BOUND },
  { file: "packages/cli/src/commands/presets.command.ts", expr: "preset.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/presets.command.ts", expr: "id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/recommend.command.ts", expr: "g.viewCommand", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/recommend.command.ts", expr: "view.command", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "REGISTRY_LIFECYCLE_FLAGS_USAGE", reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "example", reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "name", reason: BOUND },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "verb", reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "verb === 'exists' || verb === 'where' ? ' <id>' : ''", reason: CONSTANT },
  { file: "packages/cli/src/commands/report.command.ts", expr: "REPORT_FLAGS", reason: CONSTANT },
  { file: "packages/cli/src/commands/reuse-coverage.command.ts", expr: "args.positional[0]", reason: PROSE },
  { file: "packages/cli/src/commands/reuse-coverage.command.ts", expr: "USAGE", reason: CONSTANT },
  { file: "packages/cli/src/commands/rules.command.ts", expr: "requestedType", reason: PROSE },
  { file: "packages/cli/src/commands/rules.command.ts", expr: "id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/schemas.command.ts", expr: "name", reason: BOUND },
  { file: "packages/cli/src/commands/search.command.ts", expr: "format", reason: CONSTANT },
  { file: "packages/cli/src/commands/search.command.ts", expr: "listFormat", reason: PROSE },
  { file: "packages/cli/src/commands/search.command.ts", expr: "report.query", reason: PROSE },
  { file: "packages/cli/src/commands/smart-context.command.ts", expr: "saved.slug", reason: SLUG },
  { file: "packages/cli/src/commands/spec.command.ts", expr: "titleWord", reason: BOUND },
  { file: "packages/cli/src/commands/spec.command.ts", expr: "built.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/spec.command.ts", expr: "spec.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/surface.command.ts", expr: "targetWord", reason: BOUND },
  { file: "packages/cli/src/commands/surface.command.ts", expr: "op", reason: CONSTANT },
  { file: "packages/cli/src/commands/task-context.command.ts", expr: "constructMatches[0]!.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/task.command.ts", expr: "packet.suggestedGen.templateId", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/templates.command.ts", expr: "template.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/templates.command.ts", expr: "exampleVars", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/templates.command.ts", expr: "slugifyId(input.id)", reason: SLUG },
  { file: "packages/cli/src/commands/test.command.ts", expr: "message", reason: PROSE },
  { file: "packages/cli/src/commands/trace.command.ts", expr: "best.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "slug", reason: SLUG },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "existing.pid", reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "task", reason: BOUND },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "feedPath", reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "(e as Error).message", reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "root", reason: PROSE },
  { file: "packages/cli/src/diff/deleted-orphan-scope-notes.ts", expr: "rerun", reason: PROSE },
  { file: "packages/cli/src/dispatch/guard-invocation.ts", expr: "head", reason: PROSE },
  { file: "packages/cli/src/dispatch/guard-invocation.ts", expr: "label", reason: PROSE },
  { file: "packages/cli/src/dispatch/unknown-flag-refusal.ts", expr: "input.label", reason: PROSE },
  { file: "packages/cli/src/export/claude-commands-export.ts", expr: "template.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/export/claude-commands-export.ts", expr: "templateSlash(template.id)", reason: SLUG },
  { file: "packages/cli/src/export/export-formats.ts", expr: "body", reason: PROSE },
  { file: "packages/cli/src/gates/run-gate-planes.ts", expr: "rule.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/main.ts", expr: "attempted", reason: PROSE },
  { file: "packages/cli/src/main.ts", expr: "new Date().toISOString()", reason: CONSTANT },
  { file: "packages/cli/src/output/failure-hints.ts", expr: "task", reason: BOUND },
  { file: "packages/cli/src/output/output-compression.ts", expr: "result.ccrKey", reason: CONSTANT },
  { file: "packages/cli/src/quality/run-quality.ts", expr: "r.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/quality/run-quality.ts", expr: "[...noticed].join(',')", reason: CONSTANT },
  { file: "packages/cli/src/surface/no-args-landing.ts", expr: "SHARKCRAFT_VERSION", reason: CONSTANT },
  { file: "packages/cli/src/surface/not-enabled-error.ts", expr: "shellWord(command)", reason: BOUND },
  { file: "packages/cli/src/surface/not-enabled-error.ts", expr: "shellWord(view.command)", reason: BOUND },
  { file: "packages/cli/src/surface/not-enabled-error.ts", expr: "shellWord(selector)", reason: BOUND },
  { file: "packages/cli/src/surface/resolve-command-string.ts", expr: "run[0] ?? raw", reason: PROSE },
  { file: "packages/cli/src/surface/resolve-command-string.ts", expr: "a.text", reason: PROSE },
  { file: "packages/cli/src/task-next/task-next-ranker.ts", expr: "target.id", reason: REGISTRY_ID },
  { file: "packages/cli/src/task-next/task-next-ranker.ts", expr: "implementingUnverified[0]!.id", reason: REGISTRY_ID },
  { file: "packages/compress/src/text/finalize.ts", expr: "key", reason: CONSTANT },
  { file: "packages/dashboard/src/routes/graph.page.tsx", expr: "selectedId", reason: PROSE },
  { file: "packages/dashboard/src/routes/knowledge.page.tsx", expr: "e.id", reason: PROSE },
  { file: "packages/importer/src/emit/synthesize-populated.ts", expr: "description || ''", reason: PROSE },
  { file: "packages/importer/src/emit/synthesize-populated.ts", expr: "sourceLabel", reason: PROSE },
  { file: "packages/inspector/src/agent-contract.ts", expr: "t", reason: BOUND },
  { file: "packages/inspector/src/agent-handoff.ts", expr: "load.id", reason: SESSION_ID },
  { file: "packages/inspector/src/agent-handoff.ts", expr: "state.id", reason: SESSION_ID },
  { file: "packages/inspector/src/agent-handoff.ts", expr: "bundle.id", reason: SESSION_ID },
  { file: "packages/inspector/src/agent-task-prep.ts", expr: "routing[0]?.hint.id ?? '<id>'", reason: REGISTRY_ID },
  { file: "packages/inspector/src/area-explore.ts", expr: "relWord", reason: BOUND },
  { file: "packages/inspector/src/build-ci-toolchain.ts", expr: "binary.refusal.reason", reason: PROSE },
  { file: "packages/inspector/src/bundle-replay.ts", expr: "bundle.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/ci-integrity-report.ts", expr: "reportsDir", reason: PROSE },
  { file: "packages/inspector/src/code-intelligence-doctor.ts", expr: "first.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/codemod-assist.ts", expr: "rule.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/codemod-assist.ts", expr: "fileSafeId(rule.id)", reason: SLUG },
  { file: "packages/inspector/src/dashboard/dashboard-data.ts", expr: "sessionId", reason: SESSION_ID },
  { file: "packages/inspector/src/dashboard/dashboard-data.ts", expr: "tail", reason: PROSE },
  { file: "packages/inspector/src/dashboard/dashboard-knowledge.ts", expr: "entry.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/delegate-doctor.ts", expr: "r.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "riskTask", reason: BOUND },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "input.recipeId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "taskWord", reason: BOUND },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "input.escalateTo", reason: REGISTRY_ID },
  { file: "packages/inspector/src/dev-session-html.ts", expr: "id", reason: SESSION_ID },
  { file: "packages/inspector/src/dev-session.ts", expr: "input.id", reason: SESSION_ID },
  { file: "packages/inspector/src/dev-session.ts", expr: "id", reason: SESSION_ID },
  { file: "packages/inspector/src/dev-session.ts", expr: "templateId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/failure-diagnostics.ts", expr: "missing.map((m) => `--var ${callerShellWord(m) ?? '\"<name>\"'}=<value>`).join(' ')", reason: BOUND },
  { file: "packages/inspector/src/feature-bundle.ts", expr: "input.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/fix-preview.ts", expr: "issue.entryId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/fix-preview.ts", expr: "c.outcome === ReferenceCheckOutcome.Missing ? '--drop-missing' : '--drop-stale'", reason: CONSTANT },
  { file: "packages/inspector/src/fix-preview.ts", expr: "c.entryId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/fix-preview.ts", expr: "e.templateId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/fuzzy-impact.ts", expr: "best.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/fuzzy-impact.ts", expr: "best.kind === QueryMatchKind.EventToken ? '--event' : '--token'", reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "op", reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "idWord", reason: BOUND },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "reasonWord", reason: BOUND },
  { file: "packages/inspector/src/knowledge-graph.ts", expr: "toKind", reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-graph.ts", expr: "toId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "verb", reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "endOfFlags", reason: BOUND },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "word(from, oldPlaceholder)", reason: BOUND },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "word(to, newPlaceholder)", reason: BOUND },
  { file: "packages/inspector/src/onboarding-adoption.ts", expr: "input.format", reason: CONSTANT },
  { file: "packages/inspector/src/pack-asset-freshness.ts", expr: "where || '; rebuild the pack'", reason: PROSE },
  { file: "packages/inspector/src/pack-asset-freshness.ts", expr: "eg?.source ?? 'their source'", reason: PROSE },
  { file: "packages/inspector/src/pack-author.ts", expr: "input.reason ? ` --reason ${callerShellWord(input.reason) ?? '\"<reason>\"'}` : ''", reason: BOUND },
  { file: "packages/inspector/src/pack-author.ts", expr: "input.kind", reason: CONSTANT },
  { file: "packages/inspector/src/pack-contributions-inventory.ts", expr: "id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/pack-contributions-inventory.ts", expr: "kind", reason: REGISTRY_ID },
  { file: "packages/inspector/src/propose-knowledge.ts", expr: "klabel", reason: PROSE },
  { file: "packages/inspector/src/recommendation-ranking.ts", expr: "taskWord", reason: BOUND },
  { file: "packages/inspector/src/recommendation-ranking.ts", expr: "t.item.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.ok", reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.warnings", reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.errors", reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "devPacks.map((p) => p.packageName).join(', ')", reason: CONSTANT },
  { file: "packages/inspector/src/role-views.ts", expr: "t", reason: BOUND },
  { file: "packages/inspector/src/rule-quality.ts", expr: "ruleId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/rule-scaffold.ts", expr: "id", reason: PROSE },
  { file: "packages/inspector/src/rule-scaffold.ts", expr: "input.id", reason: PROSE },
  { file: "packages/inspector/src/sharkcraft-inspector.ts", expr: "detected.profile", reason: REGISTRY_ID },
  { file: "packages/inspector/src/sharkcraft-inspector.ts", expr: "i.entryId", reason: REGISTRY_ID },
  { file: "packages/inspector/src/synthesize-from-onboarding.ts", expr: "projectName", reason: PROSE },
  { file: "packages/inspector/src/task-packet.ts", expr: "tpl.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/task-packet.ts", expr: "namePlaceholder", reason: BOUND },
  { file: "packages/inspector/src/task-packet.ts", expr: "varStr ? ' ' + varStr : ''", reason: BOUND },
  { file: "packages/inspector/src/task-packet.ts", expr: "varStr : ''} --dry-run --save-plan ./.sharkcraft/plans/${tpl.id}.json`", reason: BOUND },
  { file: "packages/inspector/src/template-authoring.ts", expr: "opId", reason: CONSTANT },
  { file: "packages/inspector/src/universal-search.ts", expr: "k.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/universal-search.ts", expr: "c.convention.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/universal-search.ts", expr: "h.helper.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/universal-search.ts", expr: "report.query", reason: PROSE },
  { file: "packages/inspector/src/why-file.ts", expr: "rules[0]!.id", reason: REGISTRY_ID },
  { file: "packages/inspector/src/why-file.ts", expr: "knowledge[0]!.id", reason: REGISTRY_ID },
  { file: "packages/knowledge/src/format/knowledge-formatter.ts", expr: "successor", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/server/create-mcp-server.ts", expr: "decision.command", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/tools/dashboard-summary.tool.ts", expr: "id", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/tools/delegate-analyze.tool.ts", expr: "recipe.id", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/tools/delegate-task.tool.ts", expr: "taskWord", reason: BOUND },
  { file: "packages/mcp-server/src/tools/delegate-task.tool.ts", expr: "recipe.id", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/tools/preview-preset-application.tool.ts", expr: "idWord", reason: BOUND },
  { file: "packages/mcp-server/src/tools/r27-polyglot.tool.ts", expr: "lang && lang !== 'all' ? ' --language ' + (callerShellWord(lang) ?? '\"<language>\"') : ''", reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "idWord", reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "varWords(vars).map((w) => ` --var ${w}`).join('')", reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "varWords(vars).join(' ')", reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-registry-lifecycle.tool.ts", expr: "report.nextOffset", reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r30-fuzzy-impact.tool.ts", expr: "resolveOnly ? ' --resolve-only' : ''", reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r31-command-discovery.tool.ts", expr: "s.command", reason: REGISTRY_ID },
  { file: "packages/mcp-server/src/tools/smart-context-bundle.tool.ts", expr: "quotedTask", reason: BOUND },
  { file: "packages/presets/src/emit/synthesize-files.ts", expr: "preset.id", reason: PROSE },
];

const WRAPPED = /^(callerShellWord|quotePosixArg|renderPosixCommand)\(/;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function interpolations(tail: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] === '$' && tail[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < tail.length && depth > 0) {
        if (tail[j] === '{') depth++;
        else if (tail[j] === '}') depth--;
        j++;
      }
      out.push(tail.slice(i + 2, j - 1).trim());
      i = j - 1;
    }
  }
  const concat = /['"]\s*\+\s*([A-Za-z_][^+;]*?)(?=\s*\+|\s*;|\s*,\s*$|\s*\)\s*[,;]|\s*$)/g;
  let m: RegExpExecArray | null;
  while ((m = concat.exec(tail))) out.push(m[1]!.trim());
  return out;
}

function scan(): { file: string; line: number; expr: string }[] {
  const found: { file: string; line: number; expr: string }[] = [];
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    const src = join(ROOT, 'packages', pkg, 'src');
    try {
      statSync(src);
    } catch {
      continue;
    }
    for (const file of sources(src)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, idx) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
          const shrk = /\bshrk [a-z-]/g;
          let m: RegExpExecArray | null;
          while ((m = shrk.exec(line))) {
            for (const expr of interpolations(line.slice(m.index))) found.push({ file: relative(ROOT, file), line: idx + 1, expr });
          }
        });
    }
  }
  return found;
}

describe('alpha.33: caller and repo text in printed shrk commands', () => {
  const found = scan();
  const unwrapped = found.filter((f) => !WRAPPED.test(f.expr));

  test('every interpolation is wrapped by the quoting helper or listed with its reason', () => {
    const unreviewed = unwrapped.filter((f) => !ALLOWED.some((a) => a.file === f.file && a.expr === f.expr));
    expect(unreviewed.map((f) => `${f.file}:${f.line}: \${${f.expr}}`)).toEqual([]);
  });

  test('every allowlist entry still matches a line', () => {
    const stale = ALLOWED.filter((a) => !unwrapped.some((f) => f.file === a.file && f.expr === a.expr));
    expect(stale.map((a) => `${a.file}: ${a.expr}`)).toEqual([]);
  });

  test('no entry is listed twice', () => {
    const keys = ALLOWED.map((a) => `${a.file}\t${a.expr}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  test('the scan sees the known sites, wrapped', () => {
    expect(found.length).toBeGreaterThan(300);
    const wrapped = (file: string): boolean => found.some((f) => f.file === file && WRAPPED.test(f.expr));
    expect(wrapped('packages/mcp-server/src/tools/delegate-task.tool.ts')).toBe(false);
    expect(wrapped('packages/mcp-server/src/tools/r29-query-resolver.tool.ts')).toBe(true);
    expect(wrapped('packages/inspector/src/uncertainty.ts')).toBe(true);
    expect(wrapped('packages/cli/src/commands/ide.command.ts')).toBe(true);
  });
});
