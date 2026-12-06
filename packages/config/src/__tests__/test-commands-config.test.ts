/**
 * WP5a — the `testCommands` config key (AD-10′): the strict root schema takes
 * it, and the template rules are configuration LOAD errors (V18.2).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { loadProjectConfig } from '../config-loader.ts';
import { SharkCraftConfigSchema } from '../config-schema.ts';
import { parseTestCommandArg } from '../parse-test-command-arg.ts';

const vitest = {
  id: 'vitest',
  executor: '@nx/vitest:test',
  scope: 'specs',
  cwd: 'project',
  argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'],
};
const fallbackProject = { id: 'all', default: true, scope: 'project', cwd: 'project', argv: ['npm', 'test'] };

function messages(testCommands: unknown): string[] {
  const parsed = SharkCraftConfigSchema.safeParse({ testCommands });
  return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
}

describe('testCommands schema', () => {
  test('the strict root schema takes the key; valid templates load', () => {
    expect(SharkCraftConfigSchema.safeParse({ testCommands: [vitest, fallbackProject] }).success).toBe(true);
  });

  test('a template with neither executor nor default is a load error', () => {
    const m = messages([{ id: 'x', scope: 'specs', cwd: 'project', argv: ['t', '{spec}'] }]);
    expect(m.join('\n')).toContain('neither "executor" nor "default"');
  });

  test('a template with both executor and default is a load error', () => {
    const m = messages([{ ...vitest, default: true }]);
    expect(m.join('\n')).toContain('both "executor" and "default"');
  });

  test('two templates for one executor and scope is a load error; a different scope is fine', () => {
    expect(messages([vitest, { ...vitest, id: 'second' }]).join('\n')).toContain('second template for executor "@nx/vitest:test"');
    expect(messages([vitest, { ...vitest, id: 'p', scope: 'project', argv: ['x'] }])).toEqual([]);
    expect(
      messages([
        { id: 'a', default: true, scope: 'project', cwd: 'project', argv: ['x'] },
        { id: 'b', default: true, scope: 'project', cwd: 'workspace', argv: ['y'] },
      ]).join('\n'),
    ).toContain('second template for the default');
  });

  test('a repeated id is a load error', () => {
    expect(messages([vitest, { ...fallbackProject, id: 'vitest' }]).join('\n')).toContain('repeats id "vitest"');
  });

  test('an unknown placeholder is a load error that names it', () => {
    const m = messages([{ ...vitest, argv: ['t', '{specs}'] }]);
    expect(m.join('\n')).toContain('unknown placeholder "{specs}"');
  });

  test('malformed placeholders are load errors', () => {
    for (const arg of ['{spec', 'spec}', '{{spec}}', '{sp{ec}', '{}']) {
      expect(messages([{ ...vitest, argv: ['t', arg, '{spec}'] }]).length).toBeGreaterThan(0);
    }
  });

  test('{spec} is not allowed in the program, in a project template, or missing from a specs template', () => {
    expect(messages([{ ...vitest, argv: ['{spec}'] }]).join('\n')).toContain('cannot hold {spec}');
    expect(messages([{ ...fallbackProject, argv: ['npm', '{spec}'] }]).join('\n')).toContain('runs the whole project');
    expect(messages([{ ...vitest, argv: ['npm', 'test'] }]).join('\n')).toContain('no {spec}');
  });

  test('a misspelled key is refused (strict template)', () => {
    expect(messages([{ ...vitest, cdw: 'project' }]).length).toBeGreaterThan(0);
  });

  test('parseTestCommandArg: text and placeholders', () => {
    expect(parseTestCommandArg('--include={spec}')).toEqual({
      ok: true,
      parts: [{ text: '--include=' }, { placeholder: 'spec' }],
    } as never);
    expect(parseTestCommandArg('{project}:{projectRoot}{report}')).toMatchObject({ ok: true });
  });
});

describe('testCommands through the loader', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function load(configBody: string) {
    root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-wp5a-'));
    writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'ws' }));
    mkdirSync(nodePath.join(root, 'sharkcraft'));
    writeFileSync(nodePath.join(root, 'sharkcraft', 'sharkcraft.config.mjs'), configBody);
    return loadProjectConfig(root);
  }

  test('a local config with templates loads and keeps them', async () => {
    const r = await load(`export default { testCommands: ${JSON.stringify([vitest, fallbackProject])} };`);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.config.testCommands?.map((t) => t.id)).toEqual(['vitest', 'all']);
  });

  test('a duplicate pair fails the config LOAD with SHRK_CONFIG_INVALID', async () => {
    const r = await load(`export default { testCommands: ${JSON.stringify([vitest, { ...vitest, id: 'again' }])} };`);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('SHRK_CONFIG_INVALID');
      expect(r.error.message).toContain('second template for executor');
    }
  });
});
