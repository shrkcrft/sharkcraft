import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/**
 * alpha.33 fix round 3: the MCP tools that print a `shrk ...` command from caller text, with five
 * hostile values. Every command in the result (text and data) runs under /bin/sh with a stub `shrk`:
 * the hostile text stays inside one word, and nothing is created.
 */
const VALUES = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
  backtick: 'x`touch PWN`',
} as const;

const CONFIG = {
  delegation: {
    enabled: true,
    recipes: [
      { id: 'arch-risk-review', title: 'Architecture / risk review', mode: 'analysis', groundedOn: 'task-risk' },
      { id: 'x`y', title: 'W', guardrailGlobs: ['src/**/index.ts'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' },
      { id: 'add-barrel-export', title: 'B', guardrailGlobs: ['src/**/index.ts'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' },
    ],
  },
};

let root = '';
let ctx: { cwd: string; inspection: unknown };
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-table-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  mkdirSync(join(root, 'sharkcraft'));
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.mjs'), `export default ${JSON.stringify(CONFIG)};\n`);
  ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function commandsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const raw of value.split('\n')) {
      const line = raw.trim().replace(/^(?:[$-]|\d+\.)\s+/, '');
      if (/^shrk [a-z]/.test(line)) out.push(line);
      for (const m of raw.matchAll(/`(shrk [a-z][^`]*)`/g)) out.push(m[1]!);
    }
  } else if (Array.isArray(value)) for (const v of value) commandsIn(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) if (!/forbidden/i.test(k)) commandsIn(v, out);
  }
  return out;
}

function argvOf(command: string): string[] {
  const runnable = command.replace(/<[A-Za-z][A-Za-z -]*>/g, 'PH').replace(/\s#\s.*$/, '');
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; jq() { :; }; ${runnable}`], { cwd: root, encoding: 'utf8' });
  expect(`${command} => status ${res.status} ${res.stderr}`).toContain('status 0');
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

const TOOLS: { tool: string; input: (v: string) => Record<string, unknown> }[] = [
  { tool: 'delegate_analyze', input: (v) => ({ task: v, recipe: 'arch-risk-review' }) },
  { tool: 'start_dev_session_preview', input: (v) => ({ task: v }) },
  { tool: 'suggest_commands', input: (v) => ({ query: v }) },
  { tool: 'search_commands', input: (v) => ({ query: v }) },
  { tool: 'get_ranker_explanation', input: (v) => ({ id: 'some.id', task: v }) },
  { tool: 'get_ranker_why_not', input: (v) => ({ id: 'some.id', task: v }) },
  { tool: 'get_scaffold_coverage_report', input: (v) => ({ task: v }) },
  { tool: 'smart_context_bundle', input: (v) => ({ task: v }) },
  { tool: 'delegate_task', input: (v) => ({ task: v, recipe: 'add-barrel-export' }) },
];

describe('MCP tools keep hostile text inside one word', () => {
  for (const spec of TOOLS) {
    for (const [name, value] of Object.entries(VALUES)) {
      test(`${spec.tool}: ${name}`, async () => {
        const tool = ALL_TOOLS.find((t) => t.name === spec.tool)!;
        const res = await tool.handler(spec.input(value), ctx as never);
        const cmds = commandsIn(res);
        for (const cmd of cmds) {
          expect(cmd.includes('\n')).toBe(false);
          for (const word of argvOf(cmd)) if (word.includes('PWN')) expect(word.includes('touch PWN')).toBe(true);
        }
        expect(existsSync(join(root, 'PWN'))).toBe(false);
        // smart_context_bundle prints its hints only with a built semantic index, which this project has not
        if (name === 'quote' && spec.tool !== 'smart_context_bundle') expect(cmds.filter((c) => /pwn/i.test(c)).length).toBeGreaterThan(0);
      });
    }
  }

  test('delegate_task without a safe task: no `next`, a `nextOmitted` reason', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'delegate_task')!;
    const res = (await tool.handler({ task: 'x\ntouch PWN', recipe: 'add-barrel-export' }, ctx as never)) as { data: { next?: string; nextOmitted?: string } };
    expect(res.data.next).toBeUndefined();
    expect(res.data.nextOmitted).toContain('one shell word');
  });

  test('delegate_task with a recipe id that cannot be one word: no --apply command, a nextOmitted reason', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'delegate_task')!;
    const res = (await tool.handler({ task: 'add a re-export', recipe: 'x`y' }, ctx as never)) as { data: { next?: string; nextOmitted?: string } };
    expect(res.data.next).toBeUndefined();
    expect(res.data.nextOmitted).toContain('recipe id');
  });

  test('create_contract_approval_preview: a hostile --by / --reason is one word or the placeholder', async () => {
    writeFileSync(join(root, 'c.json'), JSON.stringify({ task: 't', allowedCommands: [] }));
    const tool = ALL_TOOLS.find((t) => t.name === 'create_contract_approval_preview')!;
    for (const [name, value] of Object.entries(VALUES)) {
      const res = (await tool.handler({ contractPath: 'c.json', approvedBy: value, reason: value }, ctx as never)) as { data?: { nextCommand?: string }; isError?: boolean };
      const cmd = res.data?.nextCommand;
      expect(cmd).toBeDefined();
      const argv = argvOf(cmd!.replace('<contract.json>', 'c.json').replace('<approval.json>', 'a.json'));
      expect(argv.slice(0, 3)).toEqual(['contract', 'approve', 'c.json']);
      const by = argv[argv.indexOf('--by') + 1]!;
      expect(by).toBe(name === 'quote' || name === 'subst' ? value : 'PH');
      expect(existsSync(join(root, 'PWN'))).toBe(false);
    }
  });
});
