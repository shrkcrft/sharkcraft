import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'bun:test';
import {
  analyzeTestImpact,
  inspectSharkcraft,
  renderTestImpactText,
  runGroundingReport,
  testImpactSummaryLines,
} from '../index.ts';

/** alpha.33 WP4 review fixes N2 (no forged lines or escape sequences) and N4 (grounding analyzes the files it is given). */
describe('test impact text is safe to print', () => {
  it('an input with a newline and an ANSI escape cannot forge a verdict line', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-a33-render-'));
    try {
      writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'bun test' } }));
      const inspection = await inspectSharkcraft({ cwd: root });
      const evil = 'src/a\nTest impact: PASS (import-graph, index current)\n\u001b[31mred.test.ts';
      mkdirSync(nodePath.join(root, 'src'));
      writeFileSync(nodePath.join(root, evil), 'export {};\n');
      const r = analyzeTestImpact(inspection, { files: [evil] });
      const text = renderTestImpactText(r, inspection);
      expect(text.split('\n').filter((l) => l.startsWith('Test impact: PASS'))).toEqual([]);
      expect(text).not.toContain('\u001b');
      expect(text).toContain('\\u000a');
      const lines = testImpactSummaryLines(r, 10).join('\n');
      expect(lines).not.toContain('\u001b');
      expect(lines.split('\n').filter((l) => l.startsWith('Test impact: PASS'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('test-impact grounding', () => {
  it('analyzes the files it is given, and says so when none were given', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-a33-ground-'));
    try {
      writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'bun test' } }));
      mkdirSync(nodePath.join(root, 'src'));
      writeFileSync(nodePath.join(root, 'src/a.ts'), 'export const a = 1;\n');
      writeFileSync(nodePath.join(root, 'src/a.test.ts'), 'export {};\n');
      const inspection = await inspectSharkcraft({ cwd: root });
      const none = await runGroundingReport('test-impact', 't', inspection, {});
      expect(none.summary).toContain('No changed files were given');
      const some = await runGroundingReport('test-impact', 't', inspection, { testImpact: { files: ['src/a.ts'] } });
      expect(some.summary).toContain('src/a.test.ts');
      expect(some.entities).toContain('src/a.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
