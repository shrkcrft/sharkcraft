import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'bun:test';
import { analyzeTestImpact, inspectSharkcraft, wholeSuiteTestCommand } from '../index.ts';

describe('test impact v2 without a graph walk', () => {
  it('names a sibling spec, says file-name and NOT VERIFIED, and carries no command', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-r10-ti-'));
    try {
      writeFileSync(
        nodePath.join(root, 'package.json'),
        JSON.stringify({ name: 'x', version: '0.0.0', scripts: { test: 'bun test' } }),
      );
      mkdirSync(nodePath.join(root, 'src'));
      mkdirSync(nodePath.join(root, 'tests'));
      writeFileSync(nodePath.join(root, 'src/foo.ts'), '');
      writeFileSync(nodePath.join(root, 'tests/foo.spec.ts'), '');
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = analyzeTestImpact(inspection, { files: ['src/foo.ts'] });
      expect(r.schema).toBe('sharkcraft.test-impact/v2');
      expect(r.specs.map((s) => s.path)).toEqual(['tests/foo.spec.ts']);
      expect(r.specs[0]!.reasons).toEqual([{ kind: 'sibling', via: 'src/foo.ts' }]);
      expect(r.analysis.method).toBe('file-name');
      expect(r.completeness.status).toBe('partial');
      expect(r.completeness.reasons.map((c) => c.code)).toContain('method-file-name');
      expect(r.verdict).toBe('not-verified');
      // WP5 brings commands; none is invented here.
      expect(r as unknown as Record<string, unknown>).not.toHaveProperty('commands');
      expect(r as unknown as Record<string, unknown>).not.toHaveProperty('selection');
      expect(wholeSuiteTestCommand(inspection).display).toContain('test');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
