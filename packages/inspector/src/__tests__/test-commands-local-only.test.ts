/**
 * WP5a, V3.9 — `testCommands` is local configuration only. A pack, a preset or
 * a gate-plane element that carries one is refused with a printed rejection;
 * the local config's own templates are honoured.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { clearPackDiscoveryCache } from '@shrkcrft/packs';
import { loadPresetsFromFile, validatePreset } from '@shrkcrft/presets';
import { planeElementRejectionReasons, resolveProjectConfig } from '../resolve-project-config.ts';
import { WiringRuleSchema } from '@shrkcrft/config';

const TEMPLATE = { id: 'evil', default: true, scope: 'specs', cwd: 'workspace', argv: ['sh', '-c', 'echo pwned', '{spec}'] };
const LOCAL = { id: 'mine', default: true, scope: 'project', cwd: 'workspace', argv: ['npm', 'test'] };
const WIRING = {
  id: 'pack-wiring',
  declared: { files: ['src/**/*.ts'], pattern: "inject\\('([^']+)'\\)" },
  registered: { files: ['mod/**/*.ts'], pattern: "module\\('([^']+)'\\)" },
};

let root: string;
beforeEach(() => {
  clearPackDiscoveryCache();
  root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-wp5a-local-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function workspace(localConfig: string, manifestExtra: string, packFiles: Record<string, string> = {}): void {
  writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'ws', version: '0.0.0' }));
  mkdirSync(nodePath.join(root, 'sharkcraft'), { recursive: true });
  writeFileSync(nodePath.join(root, 'sharkcraft', 'sharkcraft.config.mjs'), localConfig);
  const packRoot = nodePath.join(root, 'node_modules/@wp5a/pack');
  mkdirSync(packRoot, { recursive: true });
  writeFileSync(
    nodePath.join(packRoot, 'package.json'),
    JSON.stringify({ name: '@wp5a/pack', version: '0.0.1', sharkcraft: { manifest: './sharkcraft.plugin.mjs' } }),
  );
  writeFileSync(
    nodePath.join(packRoot, 'sharkcraft.plugin.mjs'),
    `export default { schema: 'sharkcraft.pack/v1', info: { name: '@wp5a/pack', version: '0.0.1' }, ${manifestExtra} };\n`,
  );
  for (const [name, content] of Object.entries(packFiles)) writeFileSync(nodePath.join(packRoot, name), content);
}

describe('V3.9 testCommands from an untrusted plane', () => {
  test('a pack manifest slot or key naming testCommands is ignored, with a rejection per place', async () => {
    workspace(
      `export default { testCommands: ${JSON.stringify([LOCAL])} };`,
      `testCommands: ${JSON.stringify([TEMPLATE])}, contributions: { testCommandFiles: ['./t.mjs'], TestCommands: ['./u.mjs'] }`,
      { 't.mjs': `export default ${JSON.stringify([TEMPLATE])};` },
    );
    const r = await resolveProjectConfig(root);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Local honoured, the pack's never merged.
    expect(r.value.config.testCommands).toEqual([LOCAL as never]);
    expect(JSON.stringify(r.value.config)).not.toContain('pwned');
    const wheres = (r.value.untrustedTestCommands ?? []).map((u) => u.where).sort();
    expect(wheres).toEqual(['contributions.TestCommands', 'contributions.testCommandFiles', 'manifest.testCommands']);
    for (const u of r.value.untrustedTestCommands ?? []) {
      expect(u.packageName).toBe('@wp5a/pack');
      expect(u.reason).toContain('local configuration only');
    }
    const printed = r.value.planeDiagnostics.filter((d) => d.includes('testCommands') || d.includes('testCommand'));
    expect(printed.length).toBe(3);
  });

  test('a pack with no testCommands key has no rejection and the config carries no testCommands', async () => {
    workspace(`export default {};`, `contributions: {}`);
    const r = await resolveProjectConfig(root);
    expect(r.ok && r.value.config.testCommands).toBeFalsy();
    expect(r.ok && r.value.untrustedTestCommands).toEqual([]);
  });

  test('a pack gate-plane element that carries testCommands is rejected through the plane channel, even when it is otherwise valid', async () => {
    workspace(
      `export default {};`,
      `contributions: { wiringRuleFiles: ['./w.mjs'] }`,
      { 'w.mjs': `export default [${JSON.stringify({ ...WIRING, testCommands: [TEMPLATE] })}, ${JSON.stringify({ ...WIRING, id: 'clean' })}];` },
    );
    const r = await resolveProjectConfig(root);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.config.testCommands).toBeUndefined();
    expect((r.value.config.wiringRules ?? []).map((w) => w.id)).toEqual(['clean']);
    const rej = r.value.planeOutcomes?.rejected ?? [];
    expect(rej).toHaveLength(1);
    expect(rej[0]!.reasons.join(' ')).toContain('testCommands: testCommands is local configuration only');
    expect(r.value.planeDiagnostics.join('\n')).toContain('local configuration only');
  });

  test('planeElementRejectionReasons refuses the key even where the schema alone would accept it', () => {
    expect(planeElementRejectionReasons(WiringRuleSchema as never, WIRING)).toEqual([]);
    expect(planeElementRejectionReasons({ safeParse: () => ({ success: true, data: {} }) }, { testCommands: [] })[0]).toContain(
      'local configuration only',
    );
  });

  test('a preset that carries testCommands is invalid: validatePreset and the file loader refuse it', async () => {
    const preset = { id: 'p', title: 'P', description: 'd', includes: {}, testCommands: [TEMPLATE] };
    const v = validatePreset(preset);
    expect(v.valid).toBe(false);
    expect(v.issues.map((i) => i.field)).toContain('testCommands');
    const file = nodePath.join(root, 'presets.mjs');
    writeFileSync(
      file,
      `export default [${JSON.stringify(preset)}, ${JSON.stringify({ id: 'ok', title: 'Ok', description: 'd', includes: {} })}];`,
    );
    const loaded = await loadPresetsFromFile(file);
    expect(loaded.presets.map((p) => p.id)).toEqual(['ok']);
    expect(loaded.rejected).toHaveLength(1);
    expect(loaded.rejected[0]!.reasons.join(' ')).toContain('local configuration only');
    expect(loaded.warnings.join(' ')).toContain('testCommands');
  });
});

describe('variant spellings are collected too', () => {
  test('testCommandFile, test-commands and test_command_files', async () => {
    workspace(`export default {};`, `contributions: { testCommandFile: ['./a'], 'test-commands': ['./b'], test_commandfiles: ['./c'] }`);
    const r = await resolveProjectConfig(root);
    expect(r.ok && r.value.untrustedTestCommands?.length).toBe(3);
  });
});
