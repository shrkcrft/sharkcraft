import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/** alpha.33 round 6: ids from repo config reach the MCP hints. */
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-guards-'));
  roots.push(root);
  const all: Record<string, string> = { 'package.json': JSON.stringify({ name: 'fx' }), ...files };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

describe('delegate_task: a recipe id from repo config', () => {
  for (const [name, id] of Object.entries({ backtick: 'x`y', newline: 'x\ny' })) {
    test(`a ${name}: no next command, nextOmitted names the reason`, async () => {
      const cfg = { delegation: { enabled: true, recipes: [{ id, title: 'R', guardrailGlobs: ['src/**'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' }] } };
      const root = project({ 'sharkcraft/sharkcraft.config.mjs': `export default ${JSON.stringify(cfg)};\n` });
      const ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
      const res = (await tool('delegate_task').handler({ task: 'add a re-export', recipe: id }, ctx as never)) as { data: { next?: string; nextOmitted?: string } };
      expect(res.data.next).toBeUndefined();
      expect(res.data.nextOmitted).toContain('recipe id');
    });
  }
});

describe('local helpers: the id word in get_helper and preview_helper_plan', () => {
  const helper = (id: string): string =>
    `export default [{ id: ${JSON.stringify(id)}, title: 'H', description: 'd', variables: [], operations: [{ kind: 'append-line', targetPath: 'src/a.ts', snippet: 'x', description: 'x' }], safety: { outputKind: 'plan' } }];\n`;

  async function ctxWith(id: string): Promise<never> {
    const root = project({
      'sharkcraft/sharkcraft.config.ts': "export default { projectName: 'fx' };\n",
      'sharkcraft/helpers.ts': helper(id),
    });
    return { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) } as never;
  }

  test('a plain id with a space: the quoted word in both hints', async () => {
    const ctx = await ctxWith('a b');
    const get = (await tool('get_helper').handler({ id: 'a b' }, ctx)) as { text: string };
    expect(get.text).toContain("`shrk helper get 'a b'`");
    const plan = (await tool('preview_helper_plan').handler({ id: 'a b', vars: {} }, ctx)) as { text: string };
    expect(plan.text).toContain("`shrk helper plan 'a b'");
  });

  for (const [name, id] of Object.entries({ backtick: 'a`b', newline: 'a\nb' })) {
    test(`a ${name} in the id: the placeholder`, async () => {
      const ctx = await ctxWith(id);
      const get = (await tool('get_helper').handler({ id }, ctx)) as { text: string };
      expect(get.text).toContain('`shrk helper get "<id>"`');
      const plan = (await tool('preview_helper_plan').handler({ id, vars: {} }, ctx)) as { text: string };
      expect(plan.text).toContain('`shrk helper plan "<id>"');
      expect(plan.text.includes('\n')).toBe(false);
    });
  }
});
