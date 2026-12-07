import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { definePreset, PresetRegistry } from '@shrkcrft/presets';
import { TaskType } from '@shrkcrft/embeddings';
import { ALL_TOOLS } from '../tools/index.ts';
import { nextCommandHints } from '../tools/smart-context-bundle.tool.ts';

/** alpha.33 fix round 4: preview_preset_application writes-adjacent commands. */
const IDS = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN',
  dash: '-touch PWN',
  backtick: 'x`touch PWN`',
} as const;

let root = '';
let inspection: Awaited<ReturnType<typeof inspectSharkcraft>>;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-preset-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  inspection = await inspectSharkcraft({ cwd: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function argvOf(command: string): string[] {
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${command}`], { cwd: root, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

describe('preview_preset_application', () => {
  for (const [name, id] of Object.entries(IDS)) {
    test(`id ${name}: one word with --write, or both commands omitted with a reason`, async () => {
      const preset = definePreset({ id, title: 'P', description: 'p', includes: {} });
      const ctx = { cwd: root, inspection: { ...inspection, presetRegistry: new PresetRegistry([preset]) } };
      const tool = ALL_TOOLS.find((t) => t.name === 'preview_preset_application')!;
      const res = (await tool.handler({ id, force: true, merge: true }, ctx as never)) as {
        data: { humanRunsApply?: string; humanRunsPatch?: string; humanRunsOmitted?: string; note: string };
      };
      if (name === 'quote' || name === 'subst') {
        expect(argvOf(res.data.humanRunsApply!)).toEqual(['presets', 'apply', id, '--write', '--force', '--merge']);
        expect(argvOf(res.data.humanRunsPatch!)).toEqual(['presets', 'patch', id, '--write']);
        expect(res.data.humanRunsOmitted).toBeUndefined();
      } else {
        expect(res.data.humanRunsApply).toBeUndefined();
        expect(res.data.humanRunsPatch).toBeUndefined();
        expect(res.data.humanRunsOmitted).toContain('one shell word');
        expect(res.data.note).not.toContain('command above');
      }
      expect(existsSync(join(root, 'PWN'))).toBe(false);
    });
  }
});

describe('smart_context_bundle next-command hints', () => {
  for (const type of [TaskType.Architecture, TaskType.Investigation, TaskType.Implementation]) {
    for (const [name, task] of Object.entries(IDS)) {
      test(`${String(type)}: ${name}`, () => {
        const hints = nextCommandHints(task, type).filter((h) => h.startsWith('shrk smart-context ') && h.includes('--focused'));
        expect(hints.length).toBeGreaterThan(0);
        for (const hint of hints) {
          const argv = argvOf(hint.replace(/\s+#.*$/, '').replace('<slug>', 'S'));
          expect(argv.slice(0, 1)).toEqual(['smart-context']);
          expect(argv[1]).toBe(name === 'quote' || name === 'subst' ? task : '<task>');
        }
        expect(existsSync(join(root, 'PWN'))).toBe(false);
      });
    }
  }
});
