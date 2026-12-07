import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/** alpha.33 fix round 2: a session id is repo text: one path segment, one shell word. */
const HOSTILE_DIR = 'x; touch PWN; #';

let base = '';
let root = '';
let ctx: { cwd: string; inspection: unknown };
beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'shrk-a33-store-'));
  root = join(base, 'proj');
  mkdirSync(join(root, '.sharkcraft', 'sessions', HOSTILE_DIR), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  writeFileSync(join(root, '.sharkcraft', 'sessions', HOSTILE_DIR, 'task.md'), '# a task\n');
  // outside the sessions store, reachable by `../../outside`
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside', 'task.md'), '# SECRET\n');
  ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!;

function argvOf(command: string): string[] {
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${command}`], { cwd: root, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

describe('dev session ids over MCP', () => {
  for (const name of ['get_dev_session', 'get_dev_status', 'get_dev_next_action', 'get_dev_report']) {
    test(`${name}: a traversal id reads nothing outside the sessions store`, async () => {
      for (const id of ['../../outside', '..', '.', 'a/b', 'a\\b']) {
        const res = (await tool(name).handler({ id }, ctx as never)) as { isError?: boolean; data?: unknown; text?: string };
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res)).not.toContain('SECRET');
      }
    });
  }

  test('a session directory named with shell syntax: the next command is one word', async () => {
    const res = (await tool('get_dev_next_action').handler({ id: HOSTILE_DIR }, ctx as never)) as { data: { command?: string; nextAction?: { command: string } } };
    const command = res.data.command ?? res.data.nextAction!.command;
    const argv = argvOf(command);
    expect(argv.some((a) => a === HOSTILE_DIR)).toBe(true);
    expect(existsSync(join(root, 'PWN'))).toBe(false);
  });

  test('list_dev_sessions lists it and a stored nextAction is never echoed', async () => {
    writeFileSync(
      join(root, '.sharkcraft', 'sessions', HOSTILE_DIR, 'session.json'),
      JSON.stringify({ schema: 'sharkcraft.dev-session/v1', id: HOSTILE_DIR, task: 't', phase: 'started', nextAction: 'shrk dev plan x; touch PWN; #', plans: [], reports: [], validations: [], appliedPlans: [], warnings: [], selectedTemplates: [], createdAt: 'a', updatedAt: 'b', projectRoot: root }),
    );
    const res = (await tool('list_dev_sessions').handler({}, ctx as never)) as { data: unknown };
    const text = JSON.stringify(res.data);
    expect(text).toContain('x; touch PWN; #');
    expect(text).not.toContain('shrk dev plan x; touch PWN');
    for (const m of text.matchAll(/"nextAction":"([^"]*)"/g)) {
      if (m[1]) argvOf(m[1]);
    }
    expect(existsSync(join(root, 'PWN'))).toBe(false);
  });
});
