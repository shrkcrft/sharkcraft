import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '@shrkcrft/graph';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/all-tools.ts';

/** alpha.33 WP4 — the MCP `get_test_impact` tool: v2, read-only, NOT VERIFIED on a drifted store (V1.12). */

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-ti-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      out.push(`${p}:${statSync(p).mtimeMs}:${e.isDirectory() ? 'd' : statSync(p).size}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

async function call(root: string, input: Record<string, unknown>): Promise<any> {
  const tool = ALL_TOOLS.find((t) => t.name === 'get_test_impact')!;
  const inspection = await inspectSharkcraft({ cwd: root });
  return (await tool.handler(input, { cwd: root, inspection } as never)).data;
}

describe('alpha.33 MCP get_test_impact', () => {
  test('a current store: v2, verdict pass, the spec the closure reaches', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const before = tree(join(root, '.sharkcraft'));
      const doc = await call(root, { files: ['src/a.ts'] });
      expect(doc.schema).toBe('sharkcraft.test-impact/v2');
      expect(doc.verdict).toBe('pass');
      expect(doc.index.state).toBe('current');
      expect(doc.specs.map((s: { path: string }) => s.path)).toEqual(['src/b.spec.ts']);
      // WP5c: the selection and the attempt are returned; the attempt directory is not created.
      expect(doc.selection.id).toMatch(/^[0-9a-f]{64}$/);
      expect(doc.selection.specs.map((x: { path: string }) => x.path)).toEqual(['src/b.spec.ts']);
      expect(doc.attempt.dir).toContain(`${doc.selection.id}/${doc.attempt.id}/`);
      expect(existsSync(doc.attempt.dir)).toBe(false);
      expect(doc.commands).toEqual([]);
      expect(doc.uncommanded).toMatchObject([{ project: 'demo', code: 'no-template' }]);
      expect(tree(join(root, '.sharkcraft'))).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a drifted store: NOT VERIFIED with the command that fixes it; nothing is written under .sharkcraft/', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(root, 'src/a.ts'), 'export const a = 2;\n');
      const before = tree(join(root, '.sharkcraft'));
      const doc = await call(root, { files: ['src/a.ts'] });
      expect(doc.verdict).toBe('not-verified');
      expect(doc.index.state).toBe('stale');
      expect(doc.nextCommand).toBe('shrk graph index --changed');
      expect(doc.selection).toBeUndefined();
      expect(doc.attempt).toBeUndefined();
      expect(doc.commands).toBeUndefined();
      expect(doc.selectionUnavailable).toContain('temporarily unavailable');
      expect(tree(join(root, '.sharkcraft'))).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a partial result on a current store: no selection, attempt or commands, nothing written (D12)', async () => {
    const root = project();
    try {
      writeFileSync(join(root, 'README.md'), '# readme\n');
      buildFullIndex({ projectRoot: root });
      const before = tree(join(root, '.sharkcraft'));
      const doc = await call(root, { files: ['README.md'] });
      expect(doc.verdict).toBe('not-verified');
      expect(doc.index.state).toBe('current');
      expect(doc.selection).toBeUndefined();
      expect(doc.attempt).toBeUndefined();
      expect(doc.commands).toBeUndefined();
      expect(doc.selectionUnavailable).toContain('conclusively unverifiable');
      expect(tree(join(root, '.sharkcraft'))).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a new file not yet indexed: stale, temporary text, never conclusive', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(root, 'src/new.ts'), 'export const n = 1;\n');
      writeFileSync(join(root, 'src/new.spec.ts'), "import { n } from './new';\nvoid n;\n");
      const doc = await call(root, { files: ['src/new.ts'] });
      expect(doc.verdict).toBe('not-verified');
      expect(doc.index.state).toBe('stale');
      expect(doc.nextCommand).toBe('shrk graph index --changed');
      expect(doc.selection).toBeUndefined();
      expect(doc.selectionUnavailable).toContain('temporarily unavailable');
      expect(doc.selectionUnavailable).not.toContain('conclusively');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('no index: file-name, NOT VERIFIED, and no .sharkcraft/ directory is created', async () => {
    const root = project();
    try {
      const doc = await call(root, { files: ['src/a.ts'] });
      expect(doc.index.state).toBe('missing');
      expect(doc.analysis.method).toBe('file-name');
      expect(doc.verdict).toBe('not-verified');
      expect(() => statSync(join(root, '.sharkcraft'))).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
