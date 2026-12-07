import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleCommand } from '../commands/bundle.command.ts';
import { devCommand } from '../commands/dev.command.ts';
import { captureStdout, makeArgs } from './_helpers/test-project.ts';

/** alpha.33 fix round 2: store ids are one path segment; stored commands are not echoed raw. */
let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-cli-store-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(root, 'outside', 'task.md'), '# SECRET\n');
  writeFileSync(join(root, 'outside', 'bundle.json'), JSON.stringify({ id: 'o', task: 'SECRET', plans: [], validations: [] }));
  mkdirSync(join(root, '.sharkcraft', 'sessions'), { recursive: true });
  mkdirSync(join(root, '.sharkcraft', 'bundles', 'b1'), { recursive: true });
  writeFileSync(
    join(root, '.sharkcraft', 'bundles', 'b1', 'bundle.json'),
    JSON.stringify({
      schema: 'sharkcraft.feature-bundle/v1', id: 'b1', task: 't', status: 'draft', riskLevel: 'low', plans: [], validations: [],
      nextAction: 'shrk bundle plan b1; touch PWN; #',
      commandHints: ['shrk doctor', 'shrk x; touch PWN', "shrk task 'ok word'"],
    }),
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(cmd: typeof devCommand, positional: string[]): Promise<{ out: string; code: number }> {
  let code = -1;
  const out = await captureStdout(async () => {
    code = await cmd.run(makeArgs(root, positional));
  });
  return { out, code };
}

describe('CLI store ids', () => {
  test('dev status of a traversal id finds nothing and prints nothing from outside', async () => {
    const { out, code } = await run(devCommand, ['status', '../../outside']);
    expect(code).not.toBe(0);
    expect(out).not.toContain('SECRET');
  });

  test('bundle show of a traversal id: not found, nothing read', async () => {
    const { out, code } = await run(bundleCommand, ['show', '../../outside']);
    expect(code).not.toBe(0);
    expect(out).not.toContain('SECRET');
  });

  test('bundle show prints the command built at creation or `bundle show`, never the stored text', async () => {
    const { out } = await run(bundleCommand, ['show', 'b1']);
    expect(out).toContain('Next: shrk bundle show b1');
    expect(out).not.toContain('touch PWN');
  });

  test('bundle commands shows plain stored hints only and says how many were withheld', async () => {
    const { out } = await run(bundleCommand, ['commands', 'b1']);
    expect(out).toContain('shrk doctor\n');
    expect(out).toContain("shrk task 'ok word'\n");
    expect(out).not.toContain('touch PWN');
    expect(out).toContain('(1 stored hint(s) not shown');
    expect(existsSync(join(root, 'PWN'))).toBe(false);
  });

  test('dev archive of a traversal id under --json is JSON, not a fatal text line', async () => {
    let code = -1;
    const out = await captureStdout(async () => {
      code = await devCommand.run(makeArgs(root, ['archive', '../../outside'], { json: true }));
    });
    expect(code).not.toBe(0);
    const parsed = JSON.parse(out) as { archived: boolean; reason: string };
    expect(parsed.archived).toBe(false);
    expect(parsed.reason).toContain('one path segment');
  });

  test('dev start prints the recomputed next command, the one dev list and the reports print', async () => {
    let code = -1;
    const out = await captureStdout(async () => {
      code = await devCommand.run(makeArgs(root, ['start', 'add a field to the form']));
    });
    expect(code).toBe(0);
    const printed = /\nNext: (.*)\n/.exec(out)![1]!;
    const { scanDevSession, devNextCommand, listDevSessions } = await import('@shrkcrft/inspector');
    const id = listDevSessions(root).find((d) => d.includes('add-a-field'))!;
    expect(printed).toBe(devNextCommand(scanDevSession(root, id)!)!);
  });
});
