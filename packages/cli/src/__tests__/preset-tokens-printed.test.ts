/**
 * C1 — presets write `<gate:…>` tokens into the repository's pipelines and
 * knowledge action hints. Every consumer that prints them must show this
 * repository's own command (or "nothing to run"), never the token.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import type { ICommandHandler } from '../command-registry.ts';
import { contextCommand } from '../commands/context.command.ts';
import {
  pipelinesContextCommand,
  pipelinesGetCommand,
  pipelinesNextCommand,
  pipelinesPlanCommand,
  pipelinesScriptCommand,
} from '../commands/pipelines.command.ts';
import { taskCommand } from '../commands/task.command.ts';
import {
  BUILTIN_PRESETS,
  PresetRegistry,
  previewPresetApplication,
  previewResolvedPresetApplication,
  resolvePreset,
  type IPresetApplyPlan,
} from '@shrkcrft/presets';

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const registry = new PresetRegistry([...BUILTIN_PRESETS]);

function planOf(id: string, root: string): IPresetApplyPlan {
  const preset = registry.get(id)!;
  return (preset.composes ?? []).length > 0
    ? previewResolvedPresetApplication(resolvePreset(registry, id), { projectRoot: root })
    : previewPresetApplication(preset, { projectRoot: root });
}

function npmFixture(scripts: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-preset-tokens-'));
  roots.push(root);
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx', version: '0.0.0', private: true, scripts }));
  return root;
}

/** Run a command handler in-process and return everything it wrote. */
async function run(handler: ICommandHandler, cwd: string, positional: string[], flags: Record<string, string | boolean> = {}): Promise<string> {
  let out = '';
  const w = (c: string | Uint8Array): boolean => {
    out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
    return true;
  };
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = w as typeof process.stdout.write;
  process.stderr.write = w as typeof process.stderr.write;
  try {
    await handler.run({
      positional,
      flags: new Map<string, string | boolean>([['cwd', cwd], ...Object.entries(flags)]),
      multiFlags: new Map(),
    });
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return out;
}

/** The built-in presets whose written files carry a placeholder. */
const WITH_TOKENS = BUILTIN_PRESETS.filter((p) => {
  const root = '/nonexistent-root';
  try {
    return planOf(p.id, root).entries.some((e) => /<gate:|<pm/.test(e.content));
  } catch {
    return false;
  }
});

describe('C1 placeholders written by presets never reach the output', () => {
  test('some built-in presets carry tokens (the test is not vacuous)', () => {
    expect(WITH_TOKENS.length).toBeGreaterThan(0);
  });

  const SCRIPT_VARIANTS: Record<string, string>[] = [{ typecheck: 'true', test: 'true' }, {}];
  for (const scripts of SCRIPT_VARIANTS) {
    for (const preset of WITH_TOKENS) {
      test(
        `${preset.id} on an npm fixture with scripts [${Object.keys(scripts).join(', ') || 'none'}]`,
        async () => {
          const root = npmFixture(scripts);
          for (const e of planOf(preset.id, root).entries) {
            mkdirSync(dirname(e.targetPath), { recursive: true });
            writeFileSync(e.targetPath, e.content);
          }
          const inspection = await inspectSharkcraft({ cwd: root });
          const TASK = 'run the typecheck and the tests before finishing';
          const outputs: string[] = [
            await run(contextCommand, root, [], { task: TASK }),
            await run(taskCommand, root, [TASK]),
            await run(taskCommand, root, [TASK], { json: true }),
          ];
          for (const p of inspection.pipelines) {
            outputs.push(
              await run(pipelinesScriptCommand, root, [p.id], { task: 'x' }),
              await run(pipelinesPlanCommand, root, [p.id], { task: 'x' }),
              await run(pipelinesGetCommand, root, [p.id]),
              await run(pipelinesNextCommand, root, [p.id], { task: 'x' }),
              await run(pipelinesContextCommand, root, [p.id], { task: TASK }),
            );
          }
          for (const out of outputs) {
            expect(out).not.toContain('<gate:');
            expect(out).not.toMatch(/<pm(-run)?>/);
          }
          const text = outputs.join('\n');
          if (Object.keys(scripts).length > 0 && inspection.pipelines.some((p) => p.steps.some((s) => (s.cliCommands ?? []).some((c) => c.includes('<gate:typecheck>'))))) {
            expect(text).toContain('npm run typecheck');
          } else if (Object.keys(scripts).length === 0 && inspection.pipelines.length > 0) {
            // No script: the command is absent and the reason is named, not guessed.
            expect(text).not.toContain('bun x tsc');
          }
        },
        120_000,
      );
    }
  }
});
