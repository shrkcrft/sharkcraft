import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorFooterFor } from '../output/failure-hints.ts';

/** alpha.33: a CLI user's text is one shell word in a printed hint command, or a placeholder. */
const TASKS = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
} as const;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'shrk-a33-cli-callerq-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('CLI failure hints print caller text safely', () => {
  for (const [name, task] of Object.entries(TASKS)) {
    test(`unknown-command footer: ${name}`, () => {
      const next = errorFooterFor('unknown-command', { task })!.next;
      expect(next.includes('\n')).toBe(false);
      const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${next}`], { cwd: dir, encoding: 'utf8' });
      expect(res.status).toBe(0);
      const argv = res.stdout.split('\0');
      argv.pop();
      expect(argv[0]).toBe('recommend');
      expect(argv).toHaveLength(2);
      expect(argv[1] === task || argv[1] === '<task>').toBe(true);
      expect(existsSync(join(dir, 'PWN'))).toBe(false);
    });
  }
});
