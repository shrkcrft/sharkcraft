/**
 * Every consumer that prints knowledge action-hint commands or pipeline
 * commands expands them (one expansion path). Each test below fails when THAT
 * consumer's expansion is removed: the `generic` preset writes `<gate:typecheck>`
 * into the `agent.briefing` entry (critical, applies to generate-code / refactor /
 * fix-bug) and into the `feature-dev` pipeline, and the task strings pull that
 * entry in.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildTaskPacket, inspectSharkcraft, type ISharkcraftInspection } from '@shrkcrft/inspector';
import { BUILTIN_PRESETS, PresetRegistry, previewPresetApplication } from '@shrkcrft/presets';
import { ALL_TOOLS } from '@shrkcrft/mcp-server';
import type { ICommandHandler } from '../command-registry.ts';
import { askCommand } from '../commands/ask.command.ts';
import { contextCommand } from '../commands/context.command.ts';
import { knowledgeGetCommand } from '../commands/knowledge.command.ts';
import { pipelinesGetCommand, pipelinesNextCommand, pipelinesScriptCommand } from '../commands/pipelines.command.ts';
import { rulesGetCommand } from '../commands/rules.command.ts';
import { taskCommand } from '../commands/task.command.ts';
import { renderExport } from '../export/export-formats.ts';

const TASK = 'generate code refactor fix bug and run the typecheck';
const NOT_CHECKED = 'not checked: configured text';
let root = '';
let inspection: ISharkcraftInspection;
const rootsToClean: string[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'shrk-consumer-exp-'));
  rootsToClean.push(root);
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx', private: true, scripts: { typecheck: 'true', test: 'true' } }));
  const preset = new PresetRegistry([...BUILTIN_PRESETS]).get('generic')!;
  for (const e of previewPresetApplication(preset, { projectRoot: root }).entries) {
    mkdirSync(dirname(e.targetPath), { recursive: true });
    writeFileSync(e.targetPath, e.content);
  }
  inspection = await inspectSharkcraft({ cwd: root });
});
afterAll(() => rootsToClean.forEach((r) => rmSync(r, { recursive: true, force: true })));

async function run(handler: ICommandHandler, positional: string[], flags: Record<string, string | boolean> = {}): Promise<string> {
  let out = '';
  const w = (c: string | Uint8Array): boolean => {
    out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
    return true;
  };
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = w as typeof process.stdout.write;
  process.stderr.write = w as typeof process.stderr.write;
  try {
    await handler.run({ positional, flags: new Map<string, string | boolean>([['cwd', root], ...Object.entries(flags)]), multiFlags: new Map() });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return out;
}

/** The tool's printed text (and its data when the data is a computed result, not a definition). */
async function tool(name: string, input: Record<string, unknown>, textOnly = false): Promise<string> {
  const t = ALL_TOOLS.find((x) => x.name === name)!;
  const r = (await t.handler(input as never, { cwd: root, inspection } as never)) as { text?: string; data?: unknown };
  return textOnly ? (r.text ?? '') : `${r.text ?? ''}\n${JSON.stringify(r.data ?? {})}`;
}

/** The command is this repository's own, and no placeholder reached the output. */
function expandedTypecheck(out: string): void {
  expect(out).toContain('npm run typecheck');
  expect(out).not.toContain('<gate:');
  expect(out).not.toMatch(/<pm(-run)?>/);
}

describe('knowledge hints (the knowledge path)', () => {
  test('task', async () => expandedTypecheck(await run(taskCommand, [TASK])));
  test('the task packet\'s actionHints', () => {
    const hints = buildTaskPacket(inspection, TASK).actionHints;
    expect(hints.verificationCommands).toContain(`cd ${root} && npm run typecheck`);
    expect(JSON.stringify(hints)).not.toContain('<gate:');
  });
  test('context', async () => expandedTypecheck(await run(contextCommand, [], { task: TASK })));
  test('ask --dry-run', async () => expandedTypecheck(await run(askCommand, [TASK], { 'dry-run': true })));
  test('knowledge get', async () => expandedTypecheck(await run(knowledgeGetCommand, ['agent.briefing'])));
  test('rules show', async () => expandedTypecheck(await run(rulesGetCommand, ['agent.briefing'])));
  test('export (every format)', () => {
    for (const format of ['agents-md', 'claude-md', 'cursor-rules'] as const) {
      expandedTypecheck(renderExport(inspection, { format }).content);
    }
  });
  test('MCP get_action_hints', async () => expandedTypecheck(await tool('get_action_hints', { task: TASK })));
  test('MCP get_relevant_context', async () => expandedTypecheck(await tool('get_relevant_context', { task: TASK, includeRules: true, maxTokens: 3000 })));
  test('MCP get_relevant_rules: data and text both expanded and marked', async () => {
    const t = ALL_TOOLS.find((x) => x.name === 'get_relevant_rules')!;
    const r = (await t.handler({ task: TASK } as never, { cwd: root, inspection } as never)) as { text?: string; data?: unknown };
    const data = JSON.stringify(r.data ?? {});
    expandedTypecheck(data);
    expect(data).toContain(NOT_CHECKED);
    // the text lists rule content only; it must still carry no raw placeholder
    expect(r.text ?? '').not.toMatch(/<gate:|<pm(-run)?>/);
  });
  test('MCP get_knowledge', async () => expandedTypecheck(await tool('get_knowledge', { id: 'agent.briefing' }, true)));
});

describe('pipelines', () => {
  test('script, next and get', async () => {
    expandedTypecheck(await run(pipelinesScriptCommand, ['feature-dev'], { task: 'x' }));
    expandedTypecheck(await run(pipelinesGetCommand, ['feature-dev']));
    // `next` prints the first step: the unit-test pipeline's only step is the `<gate:test>` command.
    const unit = inspection.pipelines.find((p) => p.steps[0]?.cliCommands?.includes('<gate:test>'))!;
    const next = await run(pipelinesNextCommand, [unit.id], { task: 'x' });
    expect(next).toContain('npm run test');
    expect(next).not.toContain('<gate:');
  });
  test('MCP get_pipeline', async () => expandedTypecheck(await tool('get_pipeline', { id: 'feature-dev' }, true)));
});

describe('plain pack text on a "run this" surface is marked (security P2)', () => {
  // `shrk context --task "<task>"` is quoted text: not plain, so it is marked wherever it is a command to run.
  test('pipelines script, exported agent actions, MCP get_action_hints and get_relevant_context', async () => {
    const outs = [
      await run(pipelinesScriptCommand, ['feature-dev'], { task: 'x' }),
      renderExport(inspection, { format: 'agents-md' }).content,
      await tool('get_action_hints', { task: TASK }),
      await tool('get_relevant_context', { task: TASK, includeRules: true, maxTokens: 3000 }),
    ];
    for (const out of outs) expect(out).toContain(NOT_CHECKED);
  });
});
