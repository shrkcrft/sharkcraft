import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCodemodAssistReport } from '@shrkcrft/inspector';
import { delegateCommand } from '../commands/delegate.command.ts';
import { ideCommand } from '../commands/ide.command.ts';
import { captureStdout, makeArgs, makeTestProject, type ITestProjectHandle } from './_helpers/test-project.ts';

/** alpha.33 fix round 1: repo-derived file names and caller text are one word in a printed command. */
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'shrk-a33-cli-sweep-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function argvOf(command: string): string[] {
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; ${command}`], { cwd: dir, encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

const HOSTILE_NAMES = ['a";touch PWN;".ts', '$(touch PWN).ts'];

describe('a file name in a printed command', () => {
  let project: ITestProjectHandle;
  beforeAll(() => {
    project = makeTestProject({ projectName: 'a33-ide', withFiles: Object.fromEntries(HOSTILE_NAMES.map((n) => [`src/${n}`, 'export {};\n'])) });
  });
  afterAll(() => project.cleanup());

  for (const name of HOSTILE_NAMES) {
    test(`ide file: ${name}`, async () => {
      const rel = `src/${name}`;
      const out = await captureStdout(async () => {
        await ideCommand.run(makeArgs(project.root, ['file', rel], { json: true }));
      });
      const parsed = JSON.parse(out) as { suggestedCommands: string[] };
      const withFile = parsed.suggestedCommands.filter((c) => c.startsWith('shrk why'));
      expect(withFile).toHaveLength(1);
      expect(argvOf(withFile[0]!)).toEqual(['why', rel]);
      for (const c of parsed.suggestedCommands.filter((x) => x.startsWith('shrk rules relevant'))) {
        expect(argvOf(c)).toEqual(['rules', 'relevant', '--task', `edit ${rel}`]);
      }
      expect(existsSync(join(dir, 'PWN'))).toBe(false);
    });
  }

  test('codemod-assist --files: a hostile name makes the placeholder, a plain list is one word', () => {
    const rule = { id: 'r', title: 'R', type: 'rule', content: 'c', tags: [] } as never;
    const report = buildCodemodAssistReport({
      rule,
      affectedFiles: [{ path: 'src/a";touch PWN;".ts' }, { path: 'src/b.ts' }],
      consumerCounts: new Map([['src/a";touch PWN;".ts', 2], ['src/b.ts', 2]]),
    });
    const cmds = report.checklist.map((c) => c.suggestedCommand).filter((c): c is string => !!c && c.startsWith('shrk impact analyze'));
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) {
      const argv = argvOf(c);
      expect(argv.slice(0, 3)).toEqual(['impact', 'analyze', '--files']);
      expect(argv).toHaveLength(4);
    }
    expect(existsSync(join(dir, 'PWN'))).toBe(false);
  });
});

describe('shrk delegate brief', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'shrk-a33-delegate-brief-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
    mkdirSync(join(root, 'sharkcraft'));
    writeFileSync(
      join(root, 'sharkcraft', 'sharkcraft.config.mjs'),
      `export default ${JSON.stringify({ delegation: { enabled: true, recipes: [{ id: 'rec', title: 'R', guardrailGlobs: ['src/**'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' }] } })};\n`,
    );
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('a task that is one shell word prints the Next block', async () => {
    const out = await captureStdout(async () => {
      await delegateCommand.run(makeArgs(root, ['brief', '$(touch PWN)'], { recipe: 'rec' }));
    });
    expect(out).toContain("\nNext:\n  shrk delegate run '$(touch PWN)' --recipe rec --apply\n");
  });

  test('a task with a line break prints no command and never "undefined"', async () => {
    const out = await captureStdout(async () => {
      await delegateCommand.run(makeArgs(root, ['brief', 'x\ntouch PWN'], { recipe: 'rec' }));
    });
    expect(out).not.toContain('undefined');
    expect(out).not.toContain('--apply\n');
    expect(out).toContain('No command is printed');
  });
});
