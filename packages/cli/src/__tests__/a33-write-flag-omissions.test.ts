import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { specCreateCommand } from '../commands/spec.command.ts';
import { captureStdout, makeArgs } from './_helpers/test-project.ts';

/** alpha.33 fix round 3: a command that writes (`--write`) is left out when the caller text cannot be one shell word. */
let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-spec-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function preview(title: string): Promise<string> {
  return captureStdout(async () => {
    await specCreateCommand.run(makeArgs(root, [title]));
  });
}

describe('spec create preview', () => {
  test('a title that is one shell word prints the --write command, quoted', async () => {
    const out = await preview('add a $(touch PWN) field');
    expect(out).toContain("$ shrk spec create 'add a $(touch PWN) field' --write\n");
    expect(existsSync(join(root, 'PWN'))).toBe(false);
  });

  for (const [name, title] of Object.entries({ newline: 'add\ntouch PWN', dash: '-add a field', backtick: 'add `touch PWN`' })) {
    test(`a title with ${name}: no --write command is printed`, async () => {
      const out = await preview(title);
      expect(out).not.toContain('--write\n');
      expect(out).not.toContain('$ shrk spec create');
    });
  }
});
