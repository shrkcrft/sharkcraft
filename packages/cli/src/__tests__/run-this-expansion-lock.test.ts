import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * alpha.33 WP3 review: every surface that tells a reader to RUN a command
 * expands every command text (`{ all: true }`), so plain pack text is marked
 * not-checked and no placeholder is printed raw. The context and hint
 * builders are where such surfaces start; a new call site, or a call that
 * loses `{ all: true }`, fails here until it is decided — expanded, or listed
 * below with its reason. The list is checked both ways.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..');
const CALLS = ['buildContext(', 'aggregateActionHints(', 'formatRulesForAi(', 'expandPipelineCommands(', 'expandKnowledgeEntriesCommands('];
/**
 * The playbook builders print the playbook they are given, so a printer must hand them
 * `expandPlaybookCommands(...).playbook` (the argument is `expanded.playbook`, not a stored
 * playbook), or list the call below. (`playbooks get` / `list` / `recommend` and the MCP
 * get_playbook / list_playbooks / recommend_playbooks never call these: they show the stored definition.)
 */
const PLAYBOOK_BUILDERS = ['buildRunbook(', 'buildPlaybookScript(', 'buildPlaybookPreview('];
const EXPANDED_ARGUMENT = /\(\s*expanded\.playbook\b/;

/** Call sites that intentionally do not expand with `all`, as (file, a substring of the line), with the reason. */
const NOT_RUN_THIS: ReadonlyArray<{ file: string; needle: string; reason: string }> = [
  { file: 'packages/context/src/context-builder.ts', needle: 'aggregateActionHints(allIncludedEntries)', reason: 'inside buildContext: its callers pass expanded entries' },
  { file: 'packages/knowledge/src/format/action-hints-formatter.ts', needle: 'aggregateActionHints([entry])', reason: 'formats one entry its caller already expanded' },
  { file: 'packages/inspector/src/task-packet.ts', needle: 'aggregateActionHints(hintCorpus).verificationCommands', reason: 'raw texts for resolveVerificationCommandSet, which expands and marks them itself' },
  { file: 'packages/mcp-server/src/tools/get-relevant-rules.tool.ts', needle: 'formatRulesForAi(shown)', reason: '`shown` is expanded with { all: true } just above' },
  { file: 'packages/cli/src/commands/pipelines.command.ts', needle: 'const shown = expandPipelineCommands(pipeline, inspection.workspace);', reason: '`pipelines get`: a definition display' },
  { file: 'packages/mcp-server/src/tools/get-pipeline.tool.ts', needle: 'expandPipelineCommands(p, ctx.inspection.workspace);', reason: 'MCP get_pipeline: a definition display' },
];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function callSites(): { file: string; line: string }[] {
  const sites: { file: string; line: string }[] = [];
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    const src = join(ROOT, 'packages', pkg, 'src');
    try {
      statSync(src);
    } catch {
      continue;
    }
    for (const file of sources(src)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (/^\s*(\/\/|\*|export function)/.test(line)) continue;
        if ([...CALLS, ...PLAYBOOK_BUILDERS].some((c) => line.includes(c))) sites.push({ file: relative(ROOT, file), line });
      }
    }
  }
  return sites;
}

/** `{ all: true }` follows the (first) listed call on the line, so it can be that call's argument. */
function marksItsCall(line: string): boolean {
  const at = Math.min(...CALLS.filter((c) => line.includes(c)).map((c) => line.indexOf(c)));
  return Number.isFinite(at) && line.indexOf('{ all: true }', at) >= 0;
}

function isExpandedPlaybookCall(line: string): boolean {
  return PLAYBOOK_BUILDERS.some((b) => line.includes(b)) && EXPANDED_ARGUMENT.test(line);
}

describe('alpha.33: run-this surfaces expand every command text', () => {
  const sites = callSites();
  test('every call site expands with { all: true } or is listed with its reason', () => {
    const undecided = sites.filter(
      (s) => !marksItsCall(s.line) && !isExpandedPlaybookCall(s.line) && !NOT_RUN_THIS.some((n) => n.file === s.file && s.line.includes(n.needle)),
    );
    expect(undecided.map((s) => `${s.file}: ${s.line.trim()}`)).toEqual([]);
  });
  test('every listed exception still exists, and matches exactly one line of its file', () => {
    const counts = NOT_RUN_THIS.map((n) => ({
      n: n.needle,
      count: sites.filter((s) => s.file === n.file && s.line.includes(n.needle)).length,
    }));
    expect(counts.filter((c) => c.count !== 1)).toEqual([]);
  });
  test('the playbook printers hand the builders the expanded playbook', () => {
    const builderSites = sites.filter((s) => PLAYBOOK_BUILDERS.some((b) => s.line.includes(b)));
    expect(builderSites.map((s) => s.file).sort()).toEqual([
      'packages/cli/src/commands/playbooks.command.ts',
      'packages/cli/src/commands/playbooks.command.ts',
      'packages/cli/src/commands/playbooks.command.ts',
      'packages/mcp-server/src/tools/playbook-script.tool.ts',
      'packages/mcp-server/src/tools/playbook-script.tool.ts',
    ]);
    expect(builderSites.every((s) => isExpandedPlaybookCall(s.line))).toBe(true);
  });
  test('the scan sees the known run-this surfaces', () => {
    expect(sites.length).toBeGreaterThan(15);
    expect(sites.some((s) => s.file === 'packages/inspector/src/task-packet.ts' && marksItsCall(s.line))).toBe(true);
  });
});
