import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/** alpha.33 fix round 1: every MCP tool that prints a `shrk ...` next command keeps caller text one word. */
const VALUES = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
  backtick: 'x`touch PWN`',
} as const;

let root = '';
let ctx: { cwd: string; inspection: unknown };
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-sweep-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function argvOf(command: string): string[] {
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${command}`], { cwd: root, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!;
const commandIn = (text: string): string | undefined => /`(shrk [^`]*)`/.exec(text)?.[1];

/** tool, its input for a hostile value, and the argv words before the value */
const SINGLE_WORD_TOOLS: readonly { name: string; input: (v: string) => Record<string, unknown>; prefix: string[]; suffix?: string[] }[] = [
  { name: 'resolve_query', input: (v) => ({ query: v }), prefix: ['trace'] },
  { name: 'trace_query', input: (v) => ({ query: v }), prefix: ['trace'] },
  { name: 'get_fuzzy_impact_report', input: (v) => ({ query: v }), prefix: ['impact'] },
  { name: 'get_polyglot_boundary_report', input: (v) => ({ language: v }), prefix: ['check', 'boundaries', '--polyglot', '--language'] },
  { name: 'get_pack_dev_status', input: (v) => ({ packPath: v }), prefix: ['packs', 'dev-status'] },
  { name: 'preview_pack_tests', input: (v) => ({ packPath: v }), prefix: ['packs', 'test'], suffix: ['--cases'] },
  { name: 'get_ranker_explanation', input: (v) => ({ id: v }), prefix: ['why'] },
  { name: 'explain_command', input: (v) => ({ query: v }), prefix: ['help'] },
];

describe('MCP next-command hints print caller text safely', () => {
  for (const spec of SINGLE_WORD_TOOLS) {
    for (const [name, value] of Object.entries(VALUES)) {
      test(`${spec.name}: ${name}`, async () => {
        const res = (await tool(spec.name).handler(spec.input(value), ctx as never)) as { text: string };
        const cmd = commandIn(res.text);
        expect(cmd).toBeDefined();
        expect(cmd!.includes('\n')).toBe(false);
        const argv = argvOf(cmd!);
        const safe = name === 'quote' || name === 'subst';
        expect(argv.slice(0, spec.prefix.length)).toEqual(spec.prefix);
        expect(argv[spec.prefix.length]).toBe(safe ? value : (spec.name === 'get_polyglot_boundary_report' ? '<language>' : spec.name === 'get_ranker_explanation' ? '<id>' : spec.name.includes('pack') ? '<path>' : '<query>'));
        expect(argv.slice(spec.prefix.length + 1)).toEqual(spec.suffix ?? []);
        expect(existsSync(join(root, 'PWN'))).toBe(false);
      });
    }
  }

  test('preview_helper_plan: a variable key that is not an identifier, or a hostile value, is one word or the placeholder', async () => {
    const list = (await tool('list_helpers').handler({}, ctx as never)) as { data: { helpers?: { id: string; source: string }[] } | { id: string; source: string }[] };
    const helpers = Array.isArray(list.data) ? list.data : (list.data.helpers ?? []);
    const helper = helpers.find((h) => h.source !== 'builtin') ?? helpers[0];
    if (!helper) return; // no helper in an empty project: the pure word builder is covered by the lock test
    for (const value of Object.values(VALUES)) {
      const res = (await tool('preview_helper_plan').handler({ id: helper.id, vars: { 'a b': value, ok: value } }, ctx as never)) as { text: string };
      const cmd = commandIn(res.text);
      if (!cmd) continue;
      expect(cmd.includes('\n')).toBe(false);
      argvOf(cmd);
      expect(existsSync(join(root, 'PWN'))).toBe(false);
    }
  });
});
