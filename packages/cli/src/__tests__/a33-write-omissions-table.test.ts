import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFixPreview, FixKind } from '@shrkcrft/inspector';
import { buildSuggestedCommand } from '../commands/infer.command.ts';
import { varArg } from '../commands/var-arg.ts';
import {
  presetsApplyCommand,
  presetsDiffCommand,
  presetsDoctorCommand,
  presetsPatchCommand,
  presetsPreviewCommand,
} from '../commands/presets.command.ts';
import { makeSurfaceNotEnabledError, renderSurfaceNotEnabledText, surfaceRefusalFor } from '../surface/not-enabled-error.ts';
import { SurfaceLayer } from '../surface/surface-layer.ts';
import { captureStdout, makeArgs } from './_helpers/test-project.ts';

/**
 * alpha.33 round 5: the write-omission paths. For a value with a line break and one with a backtick,
 * no command may carry a writing flag, and no text may read `undefined` or `null`.
 */
const BAD = { newline: 'x\nrm -rf', backtick: 'x`touch PWN`' } as const;
const WRITING = /--(?:write|apply|write-preview|write-plan)\b|\bshrk apply\b/;

function expectOmitted(text: string): void {
  expect(text).not.toMatch(WRITING);
  expect(text).not.toContain('undefined');
  expect(text).not.toContain('null');
}

describe('surface refusals (not-enabled-error)', () => {
  for (const [name, bad] of Object.entries(BAD)) {
    test(`experimental, ${name}: no enable command, the text still reads`, () => {
      const err = makeSurfaceNotEnabledError(bad);
      expect(err.enableCommand).toBeUndefined();
      expectOmitted(JSON.stringify(err.enableCommand ?? ''));
      const text = renderSurfaceNotEnabledText(err);
      expect(text).not.toContain('undefined');
      expect(text).not.toMatch(/--write/);
    });

    test(`tool-maintenance and disabled (config and profile), ${name}`, () => {
      const views = [
        { command: bad, source: 'tool-maintenance' },
        { command: bad, source: 'disabled', deniedBy: { selector: 'ok', origin: SurfaceLayer.Profile } },
        { command: 'fine', source: 'disabled', deniedBy: { selector: bad, origin: SurfaceLayer.Config } },
      ];
      for (const v of views) {
        const err = surfaceRefusalFor(v as never);
        expect(err.enableCommand).toBeUndefined();
        const text = renderSurfaceNotEnabledText(err);
        expect(text).not.toContain('undefined');
        expect(text).not.toMatch(/--write/);
      }
    });
  }
});

describe('varArg and the infer suggestion', () => {
  for (const [name, bad] of Object.entries(BAD)) {
    test(`varArg, ${name}`, () => {
      expect(varArg('k', bad)).toBe('--var "<name>=<value>"');
      expect(varArg(bad, undefined)).toBe('--var "<name>"=<value>');
      expect(varArg(bad, 'v')).toBe('--var "<name>=<value>"');
    });

    test(`infer suggested gen command, ${name}: placeholders, one line, no undefined`, () => {
      const cmd = buildSuggestedCommand(bad, { name: bad, [bad]: bad, ok: bad });
      expect(cmd.includes('\n')).toBe(false);
      expect(cmd).not.toContain('undefined');
      expect(cmd).not.toContain('`touch');
      expect(cmd).toContain('"<template>"');
    });
  }
});

// NOT a guard test. It documents why the presets --write guards (presets.command.ts 415, 566, 681)
// cannot be reached from here: validatePreset refuses a non-slug id, so a preset with a line break or a
// backtick in its id never loads. The guards stay as defence in depth; MCP preview_preset_application is
// guard-tested separately by injecting the registry (mcp-server a33-preset-and-hints.test.ts).
describe('presets: documented unreachability (validatePreset refuses a non-slug id)', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'shrk-a33-presets-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
    mkdirSync(join(root, 'sharkcraft'));
    writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.ts'), "export default { projectName: 'fx', presetFiles: ['presets.ts'] };\n");
    const presets = Object.values(BAD).map((id) => ({ id, title: 'T', description: 'd', includes: { ruleIds: ['missing.rule'] } }));
    writeFileSync(join(root, 'sharkcraft', 'presets.ts'), `export default ${JSON.stringify(presets)};\n`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // validatePreset requires a slug-style id, so a preset with a line break or backtick in its id is
  // rejected at load: no preset command is printed for it, and nothing prints `undefined`.
  for (const [name, id] of Object.entries(BAD)) {
    for (const [label, cmd] of [
      ['preview', presetsPreviewCommand],
      ['apply', presetsApplyCommand],
      ['diff', presetsDiffCommand],
      ['patch', presetsPatchCommand],
      ['doctor', presetsDoctorCommand],
    ] as const) {
      test(`${label}, ${name}: the loader refuses the id, so the preset is not found`, async () => {
        let code = 0;
        const out = await captureStdout(async () => {
          code = await cmd.run(makeArgs(root, [id]));
        });
        expect(code).not.toBe(0);
        expectOmitted(out);
      });
    }
  }
});

describe('fix preview (action-hint stubs): --write-preview is left out for an id that is not one shell word', () => {
  for (const [name, id] of Object.entries(BAD)) {
    test(`knowledge id with ${name}`, () => {
      const entry = { id, title: 'T', type: 'rule', priority: 'critical', appliesWhen: ['create a thing'], content: 'c', tags: [] };
      const report = buildFixPreview({ knowledgeEntries: [entry] } as never, { kinds: [FixKind.ActionHints] });
      const fix = report.suggestions.find((x) => x.targetId === id);
      expect(fix).toBeDefined();
      for (const c of fix!.nextCommands) {
        expect(c).not.toMatch(/--write-preview/);
        expect(c.includes('\n')).toBe(false);
        expect(c).not.toContain('undefined');
      }
      expect(fix!.nextCommands.some((c) => c.startsWith('shrk knowledge get "<id>"'))).toBe(true);
    });
  }
});
