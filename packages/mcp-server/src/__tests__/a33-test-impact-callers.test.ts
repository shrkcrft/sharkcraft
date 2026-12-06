import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '@shrkcrft/graph';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

/** alpha.33 WP4: the MCP callers inject the read-only walk into review packets and delegate grounding. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-mcp-callers-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo' }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    'sharkcraft/sharkcraft.config.mjs': `export default ${JSON.stringify({
      delegation: { enabled: true, recipes: [{ id: 'ti', mode: 'analysis', groundedOn: 'test-impact' }] },
    })};\n`,
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}
const tool = (n: string) => ALL_TOOLS.find((t) => t.name === n)!;

describe('alpha.33 WP4 MCP callers', () => {
  test('get_review_packet_v2 injects the graph walk', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
      const res = (await tool('get_review_packet_v2').handler({ files: ['src/a.ts'] }, ctx as never)) as { data: any };
      expect(res.data.testImpact.analysis.method).toBe('import-graph');
      expect(res.data.testImpact.specs.map((s: { path: string }) => s.path)).toEqual(['src/b.spec.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('delegate_analyze on a test-impact recipe analyzes the files it is given through the graph', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
      const res = (await tool('delegate_analyze').handler({ task: 't', recipe: 'ti', files: ['src/a.ts'] }, ctx as never)) as { data: { grounding: string } };
      expect(res.data.grounding).toContain('import-graph');
      expect(res.data.grounding).toContain('verified, completeness complete');
      const none = (await tool('delegate_analyze').handler({ task: 't', recipe: 'ti' }, ctx as never)) as { data: { grounding: string } };
      expect(none.data.grounding).toContain('NOT VERIFIED');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('get_test_impact gives no nextCommand when the index is current and the answer is still not verified', async () => {
    const root = project();
    try {
      buildFullIndex({ projectRoot: root });
      const ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
      const res = (await tool('get_test_impact').handler({ files: ['docs/none.md'] }, ctx as never)) as { data: any };
      expect(res.data.verdict).toBe('not-verified');
      expect(res.data.index.state).toBe('current');
      expect(res.data).not.toHaveProperty('nextCommand');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
