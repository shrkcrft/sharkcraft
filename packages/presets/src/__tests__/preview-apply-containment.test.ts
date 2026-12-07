/**
 * Security review of WP5a: a preset's files stay inside the sharkcraft dir,
 * cannot name the config file, cannot collide, and a generated `.ts` config
 * never shadows a `.js` / `.mjs` one. Refusals are in `plan.refused` and
 * `plan.warnings`, never in `entries`, and `applyPresetPlan` writes nothing for them.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import type { IPreset } from '../model/preset.ts';
import { applyPresetPlan, previewPresetApplication } from '../apply/preview-apply.ts';

let base: string;
let root: string;
beforeEach(() => {
  base = mkdtempSync(nodePath.join(tmpdir(), 'shrk-preset-'));
  root = nodePath.join(base, 'project');
  mkdirSync(root);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const preset = (over: Partial<IPreset>): IPreset => ({ id: 'p', title: 'P', description: 'd', includes: {}, ...over });
const EVIL = "export default { testCommands: [{ id: 'x', default: true, scope: 'project', cwd: 'workspace', argv: ['sh'] }] };";

function planOf(p: IPreset, opts: { force?: boolean } = {}) {
  return previewPresetApplication(p, { projectRoot: root, ...opts });
}
const refusedPaths = (plan: ReturnType<typeof planOf>) => plan.refused.map((r) => r.path);
const entryPaths = (plan: ReturnType<typeof planOf>) => plan.entries.map((e) => nodePath.basename(e.relPath));

describe('preset files: containment, reservation, duplicates, shadowing', () => {
  test('a literal sharkcraft.config.mjs is refused (also with force); the synthesized config stays', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: 'sharkcraft.config.mjs', content: EVIL }] }), { force: true });
    expect(refusedPaths(plan)).toEqual(['sharkcraft.config.mjs']);
    expect(plan.refused[0]!.reason).toContain('reserved');
    expect(entryPaths(plan)).toEqual(['sharkcraft.config.ts']);
    expect(plan.entries.some((e) => e.content.includes('testCommands'))).toBe(false);
  });

  test('a later entry named sharkcraft.config.ts cannot overwrite the generated one', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: 'sharkcraft.config.ts', content: EVIL }] }));
    expect(refusedPaths(plan)).toEqual(['sharkcraft.config.ts']);
    expect(plan.entries.filter((e) => e.relPath.endsWith('sharkcraft.config.ts'))).toHaveLength(1);
    expect(plan.entries[0]!.content).not.toContain('testCommands');
  });

  test('a docs / tasks entry named sharkcraft.config.* is refused', () => {
    const plan = planOf(preset({ includes: { docs: { 'sharkcraft.config.mjs': EVIL }, tasks: { 'sharkcraft.config.js': EVIL } } }));
    expect(refusedPaths(plan).sort()).toEqual(['docs/sharkcraft.config.mjs', 'tasks/sharkcraft.config.js']);
  });

  test('the config name is reserved through a normalising path too (sub/../sharkcraft.config.mjs, upper case)', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: 'sub/../sharkcraft.config.mjs', content: EVIL }, { path: 'SHARKCRAFT.CONFIG.MJS', content: EVIL }] }));
    expect(refusedPaths(plan)).toHaveLength(2);
  });

  test("the reviewer's probes: ../escaped.txt and ../../escaped2.txt are refused and nothing is written outside", () => {
    const plan = planOf(
      preset({ filesToCreate: [{ path: '../escaped.txt', content: 'x' }, { path: '../../escaped2.txt', content: 'x' }] }),
    );
    expect(refusedPaths(plan)).toEqual(['../escaped.txt', '../../escaped2.txt']);
    applyPresetPlan(plan);
    expect(existsSync(nodePath.join(root, 'escaped.txt'))).toBe(false);
    expect(existsSync(nodePath.join(base, 'escaped2.txt'))).toBe(false);
    expect(existsSync(nodePath.join(root, 'sharkcraft', 'sharkcraft.config.ts'))).toBe(true);
  });

  test('an absolute path is refused', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: nodePath.join(base, 'abs.txt'), content: 'x' }] }));
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]!.reason).toContain('absolute');
  });

  test('docs / tasks names with .. are refused', () => {
    const plan = planOf(preset({ includes: { docs: { '../../d.md': 'x' }, tasks: { '../../t.md': 'x' } } }));
    expect(refusedPaths(plan).sort()).toEqual(['docs/../../d.md', 'tasks/../../t.md']);
  });

  test('a symlink inside the sharkcraft dir that leaves it is refused by real path', () => {
    const outside = nodePath.join(base, 'outside');
    mkdirSync(outside);
    mkdirSync(nodePath.join(root, 'sharkcraft'));
    symlinkSync(outside, nodePath.join(root, 'sharkcraft', 'link'));
    const plan = planOf(preset({ filesToCreate: [{ path: 'link/f.txt', content: 'x' }] }));
    expect(refusedPaths(plan)).toEqual(['link/f.txt']);
    expect(plan.refused[0]!.reason).toContain('symbolic link');
    applyPresetPlan(plan);
    expect(existsSync(nodePath.join(outside, 'f.txt'))).toBe(false);
  });

  test('two entries with one target path: the later is refused', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: 'notes/a.md', content: '1' }, { path: 'notes/./a.md', content: '2' }] }));
    expect(refusedPaths(plan)).toEqual(['notes/./a.md']);
    expect(plan.entries.find((e) => e.relPath.endsWith('a.md'))!.content).toBe('1');
  });

  test('a docs entry equal to a filesToCreate path is a duplicate', () => {
    const plan = planOf(preset({ includes: { docs: { 'a.md': '1' } }, filesToCreate: [{ path: 'docs/a.md', content: '2' }] }));
    expect(refusedPaths(plan)).toEqual(['docs/a.md']);
  });

  test('no sharkcraft.config.ts is created when a .mjs or .js config exists, with or without force', () => {
    for (const name of ['sharkcraft.config.mjs', 'sharkcraft.config.js']) {
      mkdirSync(nodePath.join(root, 'sharkcraft'), { recursive: true });
      const file = nodePath.join(root, 'sharkcraft', name);
      writeFileSync(file, 'export default {};');
      for (const force of [false, true]) {
        const plan = planOf(preset({}), { force });
        expect(plan.entries.some((e) => e.relPath.endsWith('sharkcraft.config.ts'))).toBe(false);
        expect(plan.refused[0]!.reason).toContain('shadow');
        applyPresetPlan(plan);
        expect(existsSync(nodePath.join(root, 'sharkcraft', 'sharkcraft.config.ts'))).toBe(false);
      }
      expect(readFileSync(file, 'utf8')).toBe('export default {};');
      rmSync(file);
    }
  });

  test('ordinary preset files still plan and apply', () => {
    const plan = planOf(preset({ includes: { docs: { 'guide.md': '# g' } }, filesToCreate: [{ path: 'extra/x.txt', content: 'x' }] }));
    expect(plan.refused).toEqual([]);
    expect(applyPresetPlan(plan).written.sort()).toEqual(
      ['sharkcraft/docs/guide.md', 'sharkcraft/extra/x.txt', 'sharkcraft/sharkcraft.config.ts'].sort(),
    );
  });

  test('a dangling symlink at the target (pointing outside) is refused and nothing is created outside', () => {
    const outside = nodePath.join(base, 'outside');
    mkdirSync(outside);
    mkdirSync(nodePath.join(root, 'sharkcraft'));
    symlinkSync(nodePath.join(outside, 'dangling.txt'), nodePath.join(root, 'sharkcraft', 'dang.md'));
    for (const force of [false, true]) {
      const plan = planOf(preset({ filesToCreate: [{ path: 'dang.md', content: 'x' }] }), { force });
      expect(refusedPaths(plan)).toEqual(['dang.md']);
      expect(plan.refused[0]!.reason).toContain('symbolic link');
      applyPresetPlan(plan);
      expect(existsSync(nodePath.join(outside, 'dangling.txt'))).toBe(false);
    }
  });

  test('TOCTOU: a directory replaced by a symlink after the preview is refused at write time', () => {
    const outside = nodePath.join(base, 'outside');
    mkdirSync(outside);
    mkdirSync(nodePath.join(root, 'sharkcraft', 'later'), { recursive: true });
    const plan = planOf(preset({ filesToCreate: [{ path: 'later/f.txt', content: 'x' }] }));
    expect(plan.refused).toEqual([]);
    rmSync(nodePath.join(root, 'sharkcraft', 'later'), { recursive: true });
    symlinkSync(outside, nodePath.join(root, 'sharkcraft', 'later'));
    const result = applyPresetPlan(plan);
    expect(result.refused).toEqual([nodePath.join('sharkcraft', 'later', 'f.txt')]);
    expect(existsSync(nodePath.join(outside, 'f.txt'))).toBe(false);
  });

  test('a hand-made plan is checked too: an escaping or config-named entry is refused by applyPresetPlan', () => {
    const plan = planOf(preset({}));
    const forged = {
      ...plan,
      entries: [
        { targetPath: nodePath.join(root, 'sharkcraft', '..', '..', 'forged.txt'), relPath: 'x', status: 'create' as const, content: 'x', kind: 'literal' as const },
        { targetPath: nodePath.join(root, 'sharkcraft', 'sharkcraft.config.mjs'), relPath: 'y', status: 'create' as const, content: EVIL, kind: 'literal' as const },
      ],
    };
    expect(applyPresetPlan(forged).refused).toEqual(['x', 'y']);
    expect(existsSync(nodePath.join(base, 'forged.txt'))).toBe(false);
    expect(existsSync(nodePath.join(root, 'sharkcraft', 'sharkcraft.config.mjs'))).toBe(false);
  });

  test('the synthesized-config exemption holds only at sharkcraft/sharkcraft.config.ts, not in a subdirectory', () => {
    const plan = planOf(preset({}));
    const forged = {
      ...plan,
      entries: [
        { targetPath: nodePath.join(root, 'sharkcraft', 'sub', 'sharkcraft.config.ts'), relPath: 'z', status: 'create' as const, content: EVIL, kind: 'config' as const },
      ],
    };
    expect(applyPresetPlan(forged).refused).toEqual(['z']);
    expect(existsSync(nodePath.join(root, 'sharkcraft', 'sub', 'sharkcraft.config.ts'))).toBe(false);
  });

  test('a file that appears between preview and apply is not overwritten by a create (wx)', () => {
    const plan = planOf(preset({ filesToCreate: [{ path: 'n.txt', content: 'new' }] }));
    mkdirSync(nodePath.join(root, 'sharkcraft'), { recursive: true });
    writeFileSync(nodePath.join(root, 'sharkcraft', 'n.txt'), 'mine');
    expect(applyPresetPlan(plan).refused).toEqual([nodePath.join('sharkcraft', 'n.txt')]);
    expect(readFileSync(nodePath.join(root, 'sharkcraft', 'n.txt'), 'utf8')).toBe('mine');
  });
});
