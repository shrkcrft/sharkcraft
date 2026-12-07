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
 * - a wrapped call is accepted only as the WHOLE expression (`isWrapped`: one helper call, optionally
 *   `?? <literal>`); `callerShellWord(x) + raw` is flagged. What follows the expression in the enclosing
 *   string is not read, so raw text next to a wrapped interpolation in the same word is not seen;
 * - a stored command: a command string read from a file (`session.json`, `bundle.json`
 *   `nextAction` / `commandHints`) is not an interpolation, so this scan cannot see it.
 *   The readers recompute it (`devNextCommand`, `printableBundleNextAction`) or show it only
 *   when it is plain (`plainStoredCommand`); a new reader of such a field is not caught here;
 * - a listed expression is allowed for the whole file: a second, different use
 *   of the same name in that file is not re-reviewed.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..');

const BOUND = 'bound to a callerShellWord / quotePosixArg result (or to a helper that calls one) where the variable is defined';
const SLUG = 'a slug the tool generated from text with its own slug function (only letters, digits, dot and dash survive)';
const INSIDE_HELPER = 'interpolated inside the argument of a helper call (quotePosixArg / callerShellWord) on the same line: the whole text is one quoted word';
const CONSTANT = 'a constant, an enum value, a flag-set string or a number';
const PROSE = 'diagnostic, usage or label text, or a status line that echoes the user own input: not a command the reader is told to run';

interface IAllowed {
  readonly file: string;
  readonly expr: string;
  /** How many times the expression occurs unwrapped in the file: a wrapped site reverted to raw text adds one and fails. */
  readonly n: number;
  readonly reason: string;
}

const ALLOWED: readonly IAllowed[] = [
  { file: "packages/cli/src/commands/apply.command.ts", expr: "draftWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/apply.command.ts", expr: "targetWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/bundle.command.ts", expr: "planWord", n: 3, reason: BOUND },
  { file: "packages/cli/src/commands/bundle.command.ts", expr: "planFile", n: 1, reason: INSIDE_HELPER },
  { file: "packages/cli/src/commands/changelog.command.ts", expr: "scope", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/changes.command.ts", expr: "CHANGES_FLAGS", n: 4, reason: CONSTANT },
  { file: "packages/cli/src/commands/ci.command.ts", expr: "target", n: 2, reason: CONSTANT },
  { file: "packages/cli/src/commands/ci.command.ts", expr: "flagBool(args, 'quickstart') ? '--quickstart ' : ''", n: 2, reason: CONSTANT },
  { file: "packages/cli/src/commands/commands.command.ts", expr: "Object.values(CommandSurface).join('|')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "verbs.join(' ')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "verb", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/completion.command.ts", expr: "subs.join(' ')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/compress.command.ts", expr: "result.ccrKey", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/delegate.command.ts", expr: "result.diffCcrKey", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/delegate.command.ts", expr: "taskWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "plansRel", n: 3, reason: BOUND },
  { file: "packages/cli/src/commands/dev.command.ts", expr: "idWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/export.command.ts", expr: "format", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/export.command.ts", expr: "ALL_EXPORT_FORMATS.join(', ')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/gates.command.ts", expr: "all.length", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/gates.command.ts", expr: "prep.value.rules.length", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/gen.command.ts", expr: "sampleVars", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "subverb", n: 3, reason: PROSE },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "extra", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "IMPORTER_MODES.join(', ')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/graph-code-subverbs.ts", expr: "sym.label", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/graph.command.ts", expr: "id", n: 2, reason: PROSE },
  { file: "packages/cli/src/commands/graph.command.ts", expr: "sub", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/help.command.ts", expr: "near", n: 2, reason: PROSE },
  { file: "packages/cli/src/commands/import.command.ts", expr: "KNOWN_FORMATS.join(', ')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "idWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "name", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "flags ? ' ' + flags : ''", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "planWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/infer.command.ts", expr: "flags : ''} --dry-run --save-plan ${planWord}`", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/init.command.ts", expr: "decision.source", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/init.command.ts", expr: "decision.reason", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.file", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.line", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.source.kind", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "p.id.replace(/[^a-zA-Z0-9]/g, '_')", n: 1, reason: SLUG },
  { file: "packages/cli/src/commands/knowledge-propose.command.ts", expr: "body", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/migrate.command.ts", expr: "sub", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/pack-author.command.ts", expr: "id.replace(/[^a-z0-9.-]/gi, '-').toLowerCase()", n: 1, reason: SLUG },
  { file: "packages/cli/src/commands/pack-author.command.ts", expr: "slug", n: 1, reason: SLUG },
  { file: "packages/cli/src/commands/packs.command.ts", expr: "inputWord", n: 2, reason: BOUND },
  { file: "packages/cli/src/commands/pipelines.command.ts", expr: "sampleVars", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/presets.command.ts", expr: "idWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "REGISTRY_LIFECYCLE_FLAGS_USAGE", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "example", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "name", n: 3, reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "verb", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/registry.command.ts", expr: "verb === 'exists' || verb === 'where' ? ' <id>' : ''", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/report.command.ts", expr: "REPORT_FLAGS", n: 8, reason: CONSTANT },
  { file: "packages/cli/src/commands/reuse-coverage.command.ts", expr: "args.positional[0]", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/reuse-coverage.command.ts", expr: "USAGE", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/rules.command.ts", expr: "requestedType", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/schemas.command.ts", expr: "name", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/search.command.ts", expr: "format", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/search.command.ts", expr: "listFormat", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/search.command.ts", expr: "report.query", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/smart-context.command.ts", expr: "saved.slug", n: 1, reason: SLUG },
  { file: "packages/cli/src/commands/spec.command.ts", expr: "titleWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/surface.command.ts", expr: "targetWord", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/surface.command.ts", expr: "op", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/commands/templates.command.ts", expr: "exampleVars", n: 1, reason: BOUND },
  { file: "packages/cli/src/commands/templates.command.ts", expr: "slugifyId(input.id)", n: 1, reason: SLUG },
  { file: "packages/cli/src/commands/test.command.ts", expr: "message", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "slug", n: 2, reason: SLUG },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "existing.pid", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "task", n: 1, reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "feedPath", n: 2, reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "(e as Error).message", n: 2, reason: PROSE },
  { file: "packages/cli/src/commands/watch.command.ts", expr: "root", n: 1, reason: PROSE },
  { file: "packages/cli/src/diff/deleted-orphan-scope-notes.ts", expr: "rerun", n: 1, reason: PROSE },
  { file: "packages/cli/src/dispatch/guard-invocation.ts", expr: "head", n: 1, reason: PROSE },
  { file: "packages/cli/src/dispatch/guard-invocation.ts", expr: "label", n: 2, reason: PROSE },
  { file: "packages/cli/src/dispatch/unknown-flag-refusal.ts", expr: "input.label", n: 1, reason: PROSE },
  { file: "packages/cli/src/export/claude-commands-export.ts", expr: "templateSlash(template.id)", n: 2, reason: SLUG },
  { file: "packages/cli/src/export/export-formats.ts", expr: "body", n: 1, reason: PROSE },
  { file: "packages/cli/src/main.ts", expr: "attempted", n: 1, reason: PROSE },
  { file: "packages/cli/src/main.ts", expr: "new Date().toISOString()", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/output/failure-hints.ts", expr: "task", n: 1, reason: BOUND },
  { file: "packages/cli/src/output/output-compression.ts", expr: "result.ccrKey", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/quality/run-quality.ts", expr: "[...noticed].join(',')", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/surface/no-args-landing.ts", expr: "SHARKCRAFT_VERSION", n: 1, reason: CONSTANT },
  { file: "packages/cli/src/surface/not-enabled-error.ts", expr: "shellWord(command)", n: 1, reason: BOUND },
  { file: "packages/cli/src/surface/not-enabled-error.ts", expr: "shellWord(view.command)", n: 1, reason: BOUND },
  { file: "packages/cli/src/surface/resolve-command-string.ts", expr: "run[0] ?? raw", n: 1, reason: PROSE },
  { file: "packages/cli/src/surface/resolve-command-string.ts", expr: "a.text", n: 2, reason: PROSE },
  { file: "packages/compress/src/text/finalize.ts", expr: "key", n: 1, reason: CONSTANT },
  { file: "packages/importer/src/emit/synthesize-populated.ts", expr: "description || ''", n: 1, reason: PROSE },
  { file: "packages/importer/src/emit/synthesize-populated.ts", expr: "sourceLabel", n: 1, reason: PROSE },
  { file: "packages/inspector/src/agent-contract.ts", expr: "t", n: 7, reason: BOUND },
  { file: "packages/inspector/src/agent-task-prep.ts", expr: "routing[0] ? (callerShellWord(routing[0].hint.id) ?? '\"<id>\"') : '<id>'", n: 1, reason: BOUND },
  { file: "packages/inspector/src/area-explore.ts", expr: "relWord", n: 3, reason: BOUND },
  { file: "packages/inspector/src/build-ci-toolchain.ts", expr: "binary.refusal.reason", n: 1, reason: PROSE },
  { file: "packages/inspector/src/ci-integrity-report.ts", expr: "reportsDir", n: 1, reason: PROSE },
  { file: "packages/inspector/src/codemod-assist.ts", expr: "fileSafeId(rule.id)", n: 1, reason: SLUG },
  { file: "packages/inspector/src/dashboard/dashboard-data.ts", expr: "tail", n: 1, reason: PROSE },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "riskTask", n: 2, reason: BOUND },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "taskWord", n: 1, reason: BOUND },
  { file: "packages/inspector/src/delegate-grounding.ts", expr: "recipeWord", n: 1, reason: BOUND },
  { file: "packages/inspector/src/dev-session.ts", expr: "planWord", n: 1, reason: BOUND },
  { file: "packages/inspector/src/failure-diagnostics.ts", expr: "missing.map((m) => `--var ${callerShellWord(m) ?? '\"<name>\"'}=<value>`).join(' ')", n: 1, reason: BOUND },
  { file: "packages/inspector/src/feature-bundle.ts", expr: "word", n: 2, reason: BOUND },
  { file: "packages/inspector/src/fix-preview.ts", expr: "c.outcome === ReferenceCheckOutcome.Missing ? '--drop-missing' : '--drop-stale'", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/fuzzy-impact.ts", expr: "best.kind === QueryMatchKind.EventToken ? '--event' : '--token'", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "op", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "idWord", n: 3, reason: BOUND },
  { file: "packages/inspector/src/knowledge-authoring.ts", expr: "reasonWord", n: 2, reason: BOUND },
  { file: "packages/inspector/src/knowledge-graph.ts", expr: "toKind", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "verb", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "endOfFlags", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "word(from, oldPlaceholder)", n: 1, reason: BOUND },
  { file: "packages/inspector/src/knowledge-rename-command.ts", expr: "word(to, newPlaceholder)", n: 1, reason: BOUND },
  { file: "packages/inspector/src/onboarding-adoption.ts", expr: "input.format", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/pack-asset-freshness.ts", expr: "where || '; rebuild the pack'", n: 1, reason: PROSE },
  { file: "packages/inspector/src/pack-asset-freshness.ts", expr: "eg?.source ?? 'their source'", n: 1, reason: PROSE },
  { file: "packages/inspector/src/pack-author.ts", expr: "input.reason ? ` --reason ${callerShellWord(input.reason) ?? '\"<reason>\"'}` : ''", n: 1, reason: BOUND },
  { file: "packages/inspector/src/pack-author.ts", expr: "input.kind", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/propose-knowledge.ts", expr: "klabel", n: 1, reason: PROSE },
  { file: "packages/inspector/src/recommendation-ranking.ts", expr: "taskWord", n: 2, reason: BOUND },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.ok", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.warnings", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "doctor.summary.errors", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/release-readiness.ts", expr: "devPacks.map((p) => p.packageName).join(', ')", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/role-views.ts", expr: "t", n: 8, reason: BOUND },
  { file: "packages/inspector/src/synthesize-from-onboarding.ts", expr: "projectName", n: 1, reason: PROSE },
  { file: "packages/inspector/src/task-packet.ts", expr: "namePlaceholder", n: 1, reason: BOUND },
  { file: "packages/inspector/src/task-packet.ts", expr: "varStr ? ' ' + varStr : ''", n: 1, reason: BOUND },
  { file: "packages/inspector/src/task-packet.ts", expr: "varStr : ''} --dry-run --save-plan ./.sharkcraft/plans/${callerShellWord(tpl.id) ?? '\"<id>\"'}.json`", n: 1, reason: BOUND },
  { file: "packages/inspector/src/template-authoring.ts", expr: "opId", n: 1, reason: CONSTANT },
  { file: "packages/inspector/src/universal-search.ts", expr: "report.query", n: 1, reason: PROSE },
  { file: "packages/mcp-server/src/tools/delegate-task.tool.ts", expr: "taskWord", n: 1, reason: BOUND },
  { file: "packages/mcp-server/src/tools/delegate-task.tool.ts", expr: "recipeWord", n: 1, reason: BOUND },
  { file: "packages/mcp-server/src/tools/preview-preset-application.tool.ts", expr: "idWord", n: 2, reason: BOUND },
  { file: "packages/mcp-server/src/tools/preview-preset-application.tool.ts", expr: "(force ? ' --force' : '')", n: 1, reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r27-polyglot.tool.ts", expr: "lang && lang !== 'all' ? ' --language ' + (callerShellWord(lang) ?? '\"<language>\"') : ''", n: 1, reason: BOUND },
  { file: "packages/mcp-server/src/tools/r27-polyglot.tool.ts", expr: "(input.allowInstall === true ? ' --allow-install' : '')", n: 1, reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r28-changed-boundary.tool.ts", expr: "(polyglot ? ' --polyglot' : '')", n: 1, reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "idWord", n: 2, reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "varWords(vars).map((w) => ` --var ${w}`).join('')", n: 1, reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-helpers.tool.ts", expr: "varWords(vars).join(' ')", n: 1, reason: BOUND },
  { file: "packages/mcp-server/src/tools/r28-registry-lifecycle.tool.ts", expr: "report.nextOffset", n: 1, reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/r30-fuzzy-impact.tool.ts", expr: "resolveOnly ? ' --resolve-only' : ''", n: 1, reason: CONSTANT },
  { file: "packages/mcp-server/src/tools/smart-context-bundle.tool.ts", expr: "quotedTask", n: 3, reason: BOUND },
  { file: "packages/presets/src/emit/synthesize-files.ts", expr: "preset.id", n: 1, reason: PROSE },
];

const HELPER = /^\(?(callerShellWord|quotePosixArg|renderPosixCommand)\(/;

/**
 * True when the whole expression is ONE helper call, optionally followed by `?? <literal>` (the placeholder).
 * `callerShellWord(x) + raw` or `callerShellWord(x) ?? raw` is not wrapped.
 */
function isWrapped(expr: string): boolean {
  const m = HELPER.exec(expr);
  if (!m) return false;
  let depth = 0;
  let end = -1;
  for (let i = m[0].length - 1; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')' && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  // the scan can cut an expression one `)` short (a concatenation ends at the next `)`)
  if (end < 0 && depth === 1) end = expr.length;
  if (end < 0) return false;
  const rest = expr.slice(end).trim();
  const afterLiteral = /^\?\?\s*(?:'[^']*'|"[^"]*"|`[^`$]*`)([\s)\]}`:,;'"?]*)$/.exec(rest);
  return rest.replace(/^[\s)\]}`:,;'"?]*$/, '') === '' || afterLiteral !== null;
}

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
  const concat = /['"]\s*\+\s*([A-Za-z_(][^+;]*?)(?=\s*\+|\s*;|\s*,\s*$|\s*\)\s*[,;]|\s*$)/g;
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
  const unwrapped = found.filter((f) => !isWrapped(f.expr));

  const occurrences = (file: string, expr: string): number => unwrapped.filter((f) => f.file === file && f.expr === expr).length;

  test('every interpolation is wrapped by the quoting helper or listed with its reason', () => {
    const unreviewed = unwrapped.filter((f) => !ALLOWED.some((a) => a.file === f.file && a.expr === f.expr));
    expect(unreviewed.map((f) => `${f.file}:${f.line}: \${${f.expr}}`)).toEqual([]);
  });

  test('every allowlist entry matches exactly its recorded number of lines (a revert to raw text adds one)', () => {
    const off = ALLOWED.filter((a) => occurrences(a.file, a.expr) !== a.n);
    expect(off.map((a) => `${a.file}: ${a.expr} (listed ${a.n}, found ${occurrences(a.file, a.expr)})`)).toEqual([]);
  });

  /**
   * A variable that carries a quoted word (`const idWord = callerShellWord(id)`) is read at the
   * interpolation, where the scan sees only its name. The binding itself must be one helper call.
   */
  const BINDING = /^\s*(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*(.*?);?\s*$/;
  /** Bindings that are not one helper call, each with the reason it is still safe. */
  const BINDING_EXCEPTIONS: readonly { file: string; name: string; reason: string }[] = [
    { file: 'packages/cli/src/commands/infer.command.ts', name: 'name', reason: 'a ternary over undefined whose only non-literal branch is callerShellWord(vars.name) ?? <name>' },
    { file: 'packages/cli/src/output/failure-hints.ts', name: 'task', reason: 'a ternary over undefined whose only non-literal branch is callerShellWord(context.task) ?? "<task>"' },
    { file: 'packages/cli/src/commands/infer.command.ts', name: 'flags', reason: 'a map over callerShellWord(`k=v`) words' },
    { file: 'packages/cli/src/commands/delegate.command.ts', name: 'taskWord', reason: 'task ? callerShellWord(task) : the "<task>" literal' },
    { file: 'packages/cli/src/commands/dev.command.ts', name: 'plansRel', reason: 'idWord ? `.sharkcraft/sessions/${idWord}/plans` : null, idWord being one helper call' },
    { file: 'packages/mcp-server/src/tools/r28-helpers.tool.ts', name: 'idWord', reason: 'callerShellWord(id) ?? "<id>"' },
    { file: 'packages/cli/src/commands/gen.command.ts', name: 'sampleVars', reason: 'a join of varArg() words (varArg is checked below)' },
    { file: 'packages/cli/src/commands/pipelines.command.ts', name: 'sampleVars', reason: 'a join of varArg() words (varArg is checked below)' },
    { file: 'packages/cli/src/commands/templates.command.ts', name: 'exampleVars', reason: 'a join of varArg() words (varArg is checked below)' },
    { file: 'packages/inspector/src/knowledge-authoring.ts', name: 'reasonWord', reason: 'input.reason ? (callerShellWord(input.reason) ?? "<why>") : "<why>"' },
    { file: 'packages/inspector/src/role-views.ts', name: 't', reason: 'another, unrelated `t` binding (a task-specific list) exists in the file; the interpolated `t` is the callerShellWord one' },
    { file: 'packages/inspector/src/task-packet.ts', name: 'namePlaceholder', reason: 'the literal "<name>"' },
    { file: 'packages/inspector/src/task-packet.ts', name: 'varStr', reason: 'a join of template variable placeholders --var n=<n>' },
    { file: 'packages/inspector/src/delegate-grounding.ts', name: 'riskTask', reason: 'input.task ? (callerShellWord(input.task) ?? "<task>") : "<task>"' },
    { file: 'packages/mcp-server/src/tools/smart-context-bundle.tool.ts', name: 'quotedTask', reason: 'callerShellWord(task) ?? "<task>"' },
  ];
  /** Functions whose result is a quoted word: the body must call a helper. */
  const BOUND_FUNCTIONS: readonly { file: string; name: string }[] = [
    { file: 'packages/cli/src/surface/not-enabled-error.ts', name: 'shellWord' },
    { file: 'packages/cli/src/commands/var-arg.ts', name: 'varArg' },
    { file: 'packages/mcp-server/src/tools/r28-helpers.tool.ts', name: 'varWords' },
  ];

  test('every bound variable listed above is bound to one helper call', () => {
    const problems: string[] = [];
    for (const a of ALLOWED.filter((x) => x.reason === BOUND && /^[A-Za-z_]\w*$/.test(x.expr))) {
      const lines = readFileSync(join(ROOT, a.file), 'utf8').split('\n');
      const bindings = lines.map((l) => BINDING.exec(l)).filter((m): m is RegExpExecArray => m !== null && m[1] === a.expr);
      if (bindings.length === 0) {
        problems.push(`${a.file}: no binding of ${a.expr} found`);
        continue;
      }
      for (const m of bindings) {
        if (!isWrapped(m[2]!) && !BINDING_EXCEPTIONS.some((e) => e.file === a.file && e.name === a.expr)) {
          problems.push(`${a.file}: ${a.expr} = ${m[2]}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test('a binding exception names a binding that still exists, and a bound function still calls a helper', () => {
    for (const e of BINDING_EXCEPTIONS) {
      const text = readFileSync(join(ROOT, e.file), 'utf8');
      expect(new RegExp(`^\\s*(?:const|let)\\s+${e.name}\\b`, 'm').test(text)).toBe(true);
    }
    for (const f of BOUND_FUNCTIONS) {
      const text = readFileSync(join(ROOT, f.file), 'utf8');
      const at = text.search(new RegExp(`function ${f.name}\\b`));
      expect(at).toBeGreaterThanOrEqual(0);
      const body = text.slice(at, text.indexOf('\n}\n', at));
      expect(/callerShellWord\(|quotePosixArg\(/.test(body)).toBe(true);
    }
  });

  test('the binding check refuses a binding reverted to raw text', () => {
    const m = BINDING.exec('  const idWord = callerShellWord(id);')!;
    expect(isWrapped(m[2]!)).toBe(true);
    const reverted = BINDING.exec('  const idWord = id;')!;
    expect(isWrapped(reverted[2]!)).toBe(false);
    expect(isWrapped(BINDING.exec("  const idWord = callerShellWord(id) ?? '\"<id>\"';")![2]!)).toBe(true);
    expect(isWrapped(BINDING.exec('  const idWord = `x ${id}`;')![2]!)).toBe(false);
  });

  test('isWrapped accepts one helper call (with a literal placeholder) and refuses anything that continues', () => {
    expect(isWrapped('callerShellWord(x)')).toBe(true);
    expect(isWrapped(`callerShellWord(x) ?? '"<task>"'`)).toBe(true);
    expect(isWrapped(`(callerShellWord(x) ?? '"<task>"'`)).toBe(true);
    expect(isWrapped('quotePosixArg(files.join(","))')).toBe(true);
    expect(isWrapped('callerShellWord(x) + rawY')).toBe(false);
    expect(isWrapped('callerShellWord(x) ?? rawY')).toBe(false);
    expect(isWrapped(`callerShellWord(x) ?? '"<t>"' + rawY`)).toBe(false);
    expect(isWrapped('rawY')).toBe(false);
  });

  test('no entry is listed twice', () => {
    const keys = ALLOWED.map((a) => `${a.file}\t${a.expr}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  test('the scan sees the known sites, wrapped', () => {
    expect(found.length).toBeGreaterThan(300);
    const wrapped = (file: string): boolean => found.some((f) => f.file === file && isWrapped(f.expr));
    expect(wrapped('packages/mcp-server/src/tools/dev-session.tool.ts')).toBe(true);
    expect(wrapped('packages/mcp-server/src/tools/r29-query-resolver.tool.ts')).toBe(true);
    expect(wrapped('packages/inspector/src/uncertainty.ts')).toBe(true);
    expect(wrapped('packages/cli/src/commands/ide.command.ts')).toBe(true);
  });
});
