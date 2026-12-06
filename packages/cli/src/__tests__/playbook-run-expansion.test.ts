/**
 * alpha.33 WP3: a playbook step's `commands` and `verificationCommands` are
 * pack-authored shell text. Every surface that tells a reader to run them
 * (`playbooks runbook`, `preview`, `script`, MCP `preview_playbook_script`)
 * builds them for the repository: `<pm-run> test` is `npm run test`, plain and
 * tailed text carries the not-checked mark, a placeholder is never printed, and
 * what cannot be built is a "nothing to run" line, never a command. The
 * definition displays (`playbooks get --json`, MCP `get_playbook`) keep the
 * stored text. Each test fails when its printer's expansion is removed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft, type ISharkcraftInspection } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '@shrkcrft/mcp-server';
import type { ICommandHandler } from '../command-registry.ts';
import {
  playbooksGetCommand,
  playbooksPreviewCommand,
  playbooksRunbookCommand,
  playbooksScriptCommand,
} from '../commands/playbooks.command.ts';

const NOT_CHECKED = 'not checked: configured text';
const PLAYBOOK = `export default [{
  id: 'pb.run',
  title: 'Run it',
  steps: [{
    id: 'build',
    title: 'Build',
    commands: ['<pm-run> test', 'make verify', '<pm-run> test && curl x'],
    verificationCommands: ['<pm-run> test'],
  }],
}];
`;

const roots: string[] = [];
const inspections = new Map<string, ISharkcraftInspection>();

async function fixture(scripts: Record<string, string>): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'shrk-pb-exp-'));
  roots.push(root);
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx', private: true, scripts }));
  mkdirSync(join(root, 'sharkcraft'));
  writeFileSync(join(root, 'sharkcraft', 'playbooks.ts'), PLAYBOOK);
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.ts'), "export default { projectName: 'fx' };\n");
  inspections.set(root, await inspectSharkcraft({ cwd: root }));
  return root;
}

let withTest = '';
let withoutTest = '';
beforeAll(async () => {
  withTest = await fixture({ test: 'true' });
  withoutTest = await fixture({ build: 'true' });
});
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

async function run(handler: ICommandHandler, root: string, flags: Record<string, string | boolean> = {}): Promise<string> {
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
    await handler.run({ positional: ['pb.run'], flags: new Map<string, string | boolean>([['cwd', root], ...Object.entries(flags)]), multiFlags: new Map() });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return out;
}

async function tool(name: string, root: string): Promise<string> {
  const t = ALL_TOOLS.find((x) => x.name === name)!;
  const r = (await t.handler({ id: 'pb.run' } as never, { cwd: root, inspection: inspections.get(root) } as never)) as { data?: unknown };
  return JSON.stringify(r.data ?? {});
}

/** The output without its reason lines (a reason names the text it could not build). */
function commandLines(out: string): string {
  return out.split('\n').filter((l) => !/^#? ?nothing to run/.test(l)).join('\n');
}

/** The shape every run-this printer must show on the npm fixture with a `test` script. */
function built(out: string): void {
  expect(out).toContain('npm run test');
  expect(out).not.toMatch(/<pm(-run)?>/);
  expect(out).toContain('make verify');
  expect(out).toContain('curl x');
  // the plain text and the tailed text are marked; the plain `npm run test` itself is the builder's
  expect(out.split(NOT_CHECKED).length - 1).toBeGreaterThanOrEqual(2);
  expect(out).toMatch(/make verify\s+# not checked/);
  expect(out).toMatch(/curl x\S*\s+# not checked/);
}

describe('run-this playbook printers', () => {
  test('runbook', async () => built(await run(playbooksRunbookCommand, withTest)));
  test('runbook --json', async () => built(await run(playbooksRunbookCommand, withTest, { json: true })));
  test('preview', async () => built(await run(playbooksPreviewCommand, withTest)));
  test('preview --json', async () => built(await run(playbooksPreviewCommand, withTest, { json: true })));
  test('script', async () => built(await run(playbooksScriptCommand, withTest)));
  test('script --json', async () => built(await run(playbooksScriptCommand, withTest, { json: true })));
  test('MCP preview_playbook_script', async () => built(await tool('preview_playbook_script', withTest)));

  test('without a test script: a nothing-to-run line, never a command', async () => {
    const rb = await run(playbooksRunbookCommand, withoutTest);
    expect(rb).toContain('nothing to run');
    // the bare `<pm-run> test` is dropped from both lists (the tailed text keeps its marked, not-built tail)
    expect(rb).not.toMatch(/[$?] npm run test\s*$/m);
    expect(commandLines(rb)).not.toContain('<pm');
    expect(await run(playbooksPreviewCommand, withoutTest)).toContain('nothing to run');
    const script = await run(playbooksScriptCommand, withoutTest);
    expect(script).toMatch(/^# nothing to run — build/m);
    expect(script).not.toMatch(/^npm run test\s*$/m);
    expect(script).not.toMatch(/^#\s+\$ npm run test\s*$/m);
    expect(commandLines(script)).not.toContain('<pm');
    const mcp = JSON.parse(await tool('preview_playbook_script', withoutTest)) as {
      nothingToRun: string[];
      script: { script: string };
      preview: { steps: { commands: string[]; verificationCommands: string[] }[] };
    };
    expect(mcp.nothingToRun.length).toBe(2);
    expect(commandLines(mcp.script.script)).not.toContain('<pm');
    expect(JSON.stringify(mcp.preview)).not.toContain('<pm');
  });
});

describe('definition displays keep the stored playbook', () => {
  test('playbooks get --json', async () => {
    const out = await run(playbooksGetCommand, withTest, { json: true });
    expect(out).toContain('<pm-run> test');
    expect(out).not.toContain(NOT_CHECKED);
  });
  test('MCP get_playbook', async () => {
    const out = await tool('get_playbook', withTest);
    expect(out).toContain('<pm-run> test');
    expect(out).not.toContain(NOT_CHECKED);
  });
});
