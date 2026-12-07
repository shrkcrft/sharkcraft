import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDelegateAnalysisReport } from '../delegate-grounding.ts';
import { buildUncertaintySummary } from '../uncertainty.ts';
import type { ITaskPacket } from '../task-packet.ts';

/** alpha.33: a caller's task is one shell word in a printed command, or a placeholder, or the command is absent. */
const TASKS = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
} as const;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'shrk-a33-callerq-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Run a printed command with `shrk` stubbed to print its argv; one NUL-separated entry per word. */
function argvOf(command: string): string[] {
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${command}`], { cwd: dir, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

function packetFor(task: string): ITaskPacket {
  return {
    task,
    relevantTemplates: [],
    recommendedPipelines: [],
    relevantPaths: [],
    verificationCommands: [],
  } as unknown as ITaskPacket;
}

describe('inspector hint builders print caller text safely', () => {
  for (const [name, task] of Object.entries(TASKS)) {
    test(`uncertainty suggestedCommands: ${name}`, () => {
      const cmds = buildUncertaintySummary(packetFor(task)).suggestedCommands;
      expect(cmds.length).toBeGreaterThan(0);
      for (const cmd of cmds) {
        expect(cmd.includes('\n')).toBe(false);
        const argv = argvOf(cmd);
        const word = argv.find((a) => a === task || a === '<task>');
        if (cmd.includes('--action-hints')) expect(word).toBeUndefined();
        else expect(word).toBeDefined();
        expect(argv.some((a) => a.includes('touch PWN') && a !== task)).toBe(false);
      }
      expect(existsSync(join(dir, 'PWN'))).toBe(false);
    });
  }

  test('delegate escalation: a task that is not one shell word leaves the --apply command out', () => {
    const base = {
      recipeId: 'r',
      groundedOn: 'g',
      provider: 'p',
      generatedAt: 'now',
      task: 't',
      facts: { entities: [] },
      crossCheck: { findings: [], groundedCount: 0, unverifiedCount: 0 },
      escalateTo: 'patch',
    };
    const finding = (message: string) => ({ crossCheck: { ...base.crossCheck, findings: [{ message, grounded: true, refs: [], unverifiedRefs: [] }] } });
    const withNewline = buildDelegateAnalysisReport({ ...base, ...finding('a\nb') } as never);
    expect(withNewline.escalation?.next).toBeUndefined();
    expect(withNewline.markdown).not.toContain('--apply');
    const safe = buildDelegateAnalysisReport({ ...base, ...finding('$(touch PWN)') } as never);
    expect(argvOf(safe.escalation!.next!)).toEqual(['delegate', 'run', '$(touch PWN)', '--recipe', 'patch', '--apply']);
    expect(existsSync(join(dir, 'PWN'))).toBe(false);
  });
});
