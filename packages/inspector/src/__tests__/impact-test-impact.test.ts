import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'bun:test';
import {
  analyzeImpact,
  analyzeTestImpact,
  inspectSharkcraft,
  suggestTestPathFor,
} from '../index.ts';

describe('impact + test-impact', () => {
  it('analyzes architecture impact', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-imp-'));
    try {
      writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }));
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = await analyzeImpact(inspection, { files: ['src/services/user.service.ts'] });
      expect(r.affectedFiles.length).toBe(1);
      expect(r.suggestedValidationCommands.length).toBeGreaterThan(0);
      expect(['low', 'medium', 'high', 'critical']).toContain(r.risk);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('suggests test paths; a file-name analysis finds no spec and is not verified', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-imp-'));
    try {
      writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', scripts: { test: 'bun test' } }));
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = analyzeTestImpact(inspection, { files: ['src/foo.ts', 'src/bar.tsx'] });
      expect(r.inputs.map((i) => i.path)).toEqual(['src/bar.tsx', 'src/foo.ts']);
      // No graph walk was handed in: file names only, and not verified.
      expect(r.analysis.method).toBe('file-name');
      expect(r.verdict).toBe('not-verified');
      expect(r.specs).toEqual([]);
      expect(suggestTestPathFor('src/foo.ts')).toBe('tests/foo.spec.ts');
      expect(suggestTestPathFor('src/Bar.tsx')).toBe('src/Bar.test.tsx');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never lists a source .ts file as its own test', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-imp-'));
    try {
      writeFileSync(
        nodePath.join(root, 'package.json'),
        JSON.stringify({ name: 'x', version: '0.0.0', scripts: { test: 'bun test' } }),
      );
      // A real source file on disk with no matching test. The `.tsx` no-op
      // pattern used to echo this back as its own test (exists → confidence
      // 100%, runs zero tests).
      writeFileSync(nodePath.join(root, 'thing.ts'), 'export const x = 1;\n');
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = analyzeTestImpact(inspection, { files: ['thing.ts'] });
      expect(r.specs.map((x) => x.path)).not.toContain('thing.ts');
      expect(r.totals.specs).toBe(0);
      expect(r.verdict).toBe('not-verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
