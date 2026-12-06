import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLanguageCommandReport, renderLanguageCommandsText } from '../languages/command-inference.ts';
import { UNVERIFIED_BINARY_MARK } from '../unverified-binary-mark.ts';

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

test('`languages commands` prints the lint command of a Yarn PnP repository marked as unverified (N2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shrk-pnp-'));
  roots.push(root);
  writeFileSync(join(root, 'yarn.lock'), '');
  writeFileSync(join(root, '.pnp.cjs'), '');
  writeFileSync(join(root, '.eslintrc.json'), '{}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'true' } }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  const report = await buildLanguageCommandReport(root);
  const text = renderLanguageCommandsText(report);
  expect(text).toContain('yarn exec eslint .');
  expect(text).toContain(UNVERIFIED_BINARY_MARK);
});
