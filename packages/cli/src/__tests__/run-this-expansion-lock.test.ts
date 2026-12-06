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
const CALLS = ['buildContext(', 'aggregateActionHints(', 'formatRulesForAi(', 'expandPipelineCommands('];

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
        if (CALLS.some((c) => line.includes(c))) sites.push({ file: relative(ROOT, file), line });
      }
    }
  }
  return sites;
}

describe('alpha.33: run-this surfaces expand every command text', () => {
  const sites = callSites();
  test('every call site expands with { all: true } or is listed with its reason', () => {
    const undecided = sites.filter(
      (s) => !s.line.includes('{ all: true }') && !NOT_RUN_THIS.some((n) => n.file === s.file && s.line.includes(n.needle)),
    );
    expect(undecided.map((s) => `${s.file}: ${s.line.trim()}`)).toEqual([]);
  });
  test('every listed exception still exists', () => {
    const ghosts = NOT_RUN_THIS.filter((n) => !sites.some((s) => s.file === n.file && s.line.includes(n.needle)));
    expect(ghosts).toEqual([]);
  });
  test('the scan sees the known run-this surfaces', () => {
    expect(sites.length).toBeGreaterThan(15);
    expect(sites.some((s) => s.file === 'packages/inspector/src/task-packet.ts' && s.line.includes('{ all: true }'))).toBe(true);
  });
});
