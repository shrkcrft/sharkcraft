import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/** alpha.33: an MCP client's text is one shell word in a printed command, or a placeholder, or the command is absent. */
const TASKS = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
} as const;

const CONFIG = {
  delegation: {
    enabled: true,
    recipes: [{ id: 'rec', title: 'R', guardrailGlobs: ['src/**'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' }],
  },
};

let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-callerq-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  mkdirSync(join(root, 'sharkcraft'));
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.mjs'), `export default ${JSON.stringify(CONFIG)};\n`);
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

describe('MCP tools print caller text safely', () => {
  for (const [name, task] of Object.entries(TASKS)) {
    test(`delegate_task next: ${name}`, async () => {
      const ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
      const res = (await tool('delegate_task').handler({ task, recipe: 'rec' }, ctx as never)) as { data: { next?: string } };
      if (name === 'quote' || name === 'subst') {
        expect(argvOf(res.data.next!)).toEqual(['delegate', 'run', task, '--recipe', 'rec', '--apply']);
      } else {
        expect(res.data.next).toBeUndefined();
      }
      expect(existsSync(join(root, 'PWN'))).toBe(false);
    });

    test(`delegate_analyze / explain_command / dev preview text: ${name}`, async () => {
      const res = (await tool('explain_command').handler({ query: task }, {} as never)) as { text: string };
      const cmd = /`(shrk [^`]*)`/.exec(res.text)![1]!;
      expect(cmd.includes('\n')).toBe(false);
      const argv = argvOf(cmd);
      expect(argv[0]).toBe('help');
      expect(argv).toHaveLength(2);
      expect(argv[1] === task || argv[1] === '<query>').toBe(true);
      expect(existsSync(join(root, 'PWN'))).toBe(false);
    });
  }
});
