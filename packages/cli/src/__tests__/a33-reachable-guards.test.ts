import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ok, type AppError, type Result } from '@shrkcrft/core';
import type { IAiProvider, IAiRequest, IAiResponse } from '@shrkcrft/ai';
import type { IDelegateRecipe } from '@shrkcrft/config';
import { delegateCommand, executeDelegateRun } from '../commands/delegate.command.ts';
import { devCommand } from '../commands/dev.command.ts';
import { registrationsCommand } from '../commands/registrations.command.ts';
import { specCreateCommand, specVerifyCommand } from '../commands/spec.command.ts';
import { buildSuggestedCommand } from '../commands/infer.command.ts';
import { templatesScaffoldCommand } from '../commands/templates.command.ts';
import { runCli } from '../main.ts';
import { captureStdout, makeArgs } from './_helpers/test-project.ts';

/**
 * alpha.33 round 6: guards that repo data or CLI input can reach. A value with a line break or a
 * backtick leaves the writing command out, prints no `null` / `undefined`, and gives the documented
 * reason; a plain value `a b` prints the quoted word.
 */
const WRITING = /--(?:write|apply|write-preview|write-plan)\b|\bshrk apply\b/;
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function project(files: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-guards-'));
  roots.push(root);
  const all: Record<string, string | null> = {
    'package.json': JSON.stringify({ name: 'fx', version: '0.0.0' }),
    'sharkcraft/sharkcraft.config.ts': "export default { projectName: 'fx' };\n",
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    if (body === null) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

async function capture(fn: () => unknown): Promise<{ out: string; err: string }> {
  const origErr = process.stderr.write.bind(process.stderr);
  let err = '';
  (process.stderr as { write: unknown }).write = (c: string | Uint8Array): boolean => {
    err += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
    return true;
  };
  try {
    const out = await captureStdout(async () => {
      await fn();
    });
    return { out, err };
  } finally {
    (process.stderr as { write: unknown }).write = origErr;
  }
}

function clean(text: string): void {
  expect(text).not.toContain('undefined');
  expect(text).not.toContain('null');
}

describe('spec verify: the frontmatter id is repo data', () => {
  let root = '';
  let dir = '';
  beforeAll(async () => {
    root = project({});
    await captureStdout(async () => {
      await specCreateCommand.run(makeArgs(root, ['A title'], { write: true }));
    });
    dir = join(root, '.sharkcraft', 'specs', readdirSync(join(root, '.sharkcraft', 'specs'))[0]!);
  });

  function setId(yamlValue: string): void {
    const f = join(dir, 'spec.md');
    writeFileSync(f, readFileSync(f, 'utf8').replace(/^id: .*$/m, `id: ${yamlValue}`));
  }
  const ref = (): string => dir.split('/').pop()!;

  for (const [name, value] of Object.entries({ backtick: '"a`b"', newline: '"a\\nb"' })) {
    test(`a ${name} in the id: no --write-plan command, the id is escaped on one line`, async () => {
      setId(value);
      const { err } = await capture(() => specVerifyCommand.run(makeArgs(root, [ref()])));
      expect(err).toContain('Refusing: spec');
      expect(err).not.toMatch(WRITING);
      expect(err.trim().split('\n').length).toBe(1);
      clean(err);
    });
  }

  test('a plain id with a space prints the quoted word', async () => {
    setId('"a b"');
    const { err } = await capture(() => specVerifyCommand.run(makeArgs(root, [ref()])));
    expect(err).toContain("`shrk spec implement 'a b' --write-plan`");
  });
});

describe('delegate: a recipe id from repo config', () => {
  function withRecipe(id: string): string {
    const cfg = { delegation: { enabled: true, recipes: [{ id, title: 'R', guardrailGlobs: ['src/**'], allowedOps: ['export'], verificationIds: [], riskCeiling: 'low' }] } };
    return project({ 'sharkcraft/sharkcraft.config.mjs': `export default ${JSON.stringify(cfg)};\n`, 'sharkcraft/sharkcraft.config.ts': null });
  }

  for (const [name, id] of Object.entries({ backtick: 'x`y', newline: 'x\ny' })) {
    test(`brief, recipe id with ${name}: no --apply command, nextOmitted names the reason`, async () => {
      const root = withRecipe(id);
      const { out, err } = await capture(() =>
        delegateCommand.run(makeArgs(root, ['brief', 'add a re-export'], { recipe: id, json: true })),
      );
      const parsed = JSON.parse(out) as { next?: string; nextOmitted?: string };
      expect(parsed.next).toBeUndefined();
      expect(parsed.nextOmitted).toContain('recipe id');
      expect(out + err).not.toMatch(/--apply\b[^"]*shrk|shrk delegate run/);
      const text = await capture(() => delegateCommand.run(makeArgs(root, ['brief', 'add a re-export'], { recipe: id })));
      expect(text.out).not.toContain('shrk delegate run');
      expect(text.out).toContain('No command is printed');
      clean(text.out);
    });
  }

  test('brief, plain recipe id with a space: the quoted word', async () => {
    const root = withRecipe('a b');
    const { out } = await capture(() => delegateCommand.run(makeArgs(root, ['brief', 'add a re-export'], { recipe: 'a b' })));
    expect(out).toContain("shrk delegate run 'add a re-export' --recipe 'a b' --apply");
  });
});

// executeDelegateRun, as in delegate-run.test.ts
const SECRET = 'a33-round6';
function fakeProvider(): IAiProvider {
  return {
    id: 'fake',
    name: 'fake',
    configure() {},
    isReady() {
      return true;
    },
    async send(_r: IAiRequest): Promise<Result<IAiResponse, AppError>> {
      return ok({ content: JSON.stringify({ ops: [{ targetPath: 'src/index.ts', operation: { kind: 'export', from: './added' } }] }), model: 'm' });
    },
  };
}
const RECIPE: IDelegateRecipe = { id: 'add-barrel-export', title: 'B', guardrailGlobs: ['src/**'], allowedOps: ['export'], verificationIds: [] };

describe('delegate run without --apply: the saved plan path', () => {
  async function run(planPath: string): Promise<string> {
    const root = project({ 'src/index.ts': "export * from './a';\n" });
    const r = await executeDelegateRun({
      task: "add export of './added'",
      recipe: RECIPE,
      projectRoot: root,
      provider: fakeProvider(),
      apply: false,
      planSecret: SECRET,
      planPath: join(root, planPath),
    });
    expect(r.status).toBe('generated');
    return `${r.message}|${root}`;
  }

  test('a plain path with a space: the quoted word, twice the same', async () => {
    const [message, root] = (await run('plans dir/p.plan.json')).split('|') as [string, string];
    expect(message).toContain(`\`shrk apply '${root}/plans dir/p.plan.json' --verify-signature\``);
  });

  for (const [name, p] of Object.entries({ backtick: 'a`b.plan.json', newline: 'a\nb.plan.json' })) {
    test(`a ${name} in the path: no apply command, the reason is given`, async () => {
      const [message] = (await run(p)).split('|') as [string];
      expect(message).not.toContain('shrk apply');
      expect(message).toContain('no command is printed');
      clean(message);
    });
  }
});

describe('registrations plan --save-plan', () => {
  const HINT = "export default [{ id: 'rh.one', title: 'One', discovery: { targetFile: 'src/a.ts' }, operations: [{ kind: 'append', snippet: 'x' }] }];\n";
  let root = '';
  beforeAll(() => {
    root = project({ 'sharkcraft/registration-hints.ts': HINT, 'src/a.ts': 'export const a = 1;\n' });
  });

  test('a plain path with a space: the quoted apply command', async () => {
    const { out } = await capture(() => registrationsCommand.run(makeArgs(root, ['plan', 'rh.one'], { 'save-plan': 'out dir/plan.json' })));
    expect(out).toContain(`Apply: shrk apply '${join(root, 'out dir', 'plan.json')}' --verify-signature`);
  });

  for (const [name, p] of Object.entries({ backtick: 'a`b.json', newline: 'a\nb.json' })) {
    test(`a ${name} in the path: no Apply line`, async () => {
      const { out } = await capture(() => registrationsCommand.run(makeArgs(root, ['plan', 'rh.one'], { 'save-plan': p })));
      expect(out).toContain('Saved registration-hint plan');
      expect(out).not.toMatch(WRITING);
      expect(out).not.toContain('Apply:');
    });
  }
});

describe('surface.disabled with a selector that has a line break', () => {
  // the selector matcher trims, so "\nbundle *" still names every bundle command
  const root = project({
    'sharkcraft/sharkcraft.config.ts': "export default { projectName: 'fx', surface: { disabled: ['\\nbundle *'] } };\n",
  });

  test('the gate refusal and `surface enable` print no allow --write command', async () => {
    const gate = await capture(() => runCli(['--cwd', root, 'bundle', 'list']));
    expect(gate.err).toContain('disabled in this repository');
    expect(gate.err).not.toMatch(/--write/);
    clean(gate.err);
    const enable = await capture(() => runCli(['--cwd', root, 'surface', 'enable', 'bundle list']));
    expect(enable.err).toContain('disabled by surface.disabled');
    expect(enable.err).not.toMatch(/surface allow|--write/);
    clean(enable.err);
  });
});

describe('dev start: the printed apply and continue commands', () => {
  test('the next-steps file names the generated session id exactly', async () => {
    const root = project({});
    await captureStdout(async () => {
      await devCommand.run(makeArgs(root, ['start', 'add a field to the form']));
    });
    const id = readdirSync(join(root, '.sharkcraft', 'sessions'))[0]!;
    const steps = readFileSync(join(root, '.sharkcraft', 'sessions', id, 'next-steps.md'), 'utf8');
    expect(steps).toContain(`shrk apply .sharkcraft/sessions/${id}/plans/<plan>.json --verify-signature`);
    expect(steps).toContain(`shrk dev validate ${id}`);
    expect(existsSync(join(root, '.sharkcraft', 'sessions', id))).toBe(true);
  });
});

describe('infer: inferred template variable names and values are repo text', () => {
  for (const [name, bad] of Object.entries({ newline: 'x\ny', backtick: 'x`touch PWN`' })) {
    test(`a ${name} in the template id, the name and a variable`, () => {
      const cmd = buildSuggestedCommand(bad, { name: bad, [bad]: 'v', k: bad });
      expect(cmd.includes('\n')).toBe(false);
      expect(cmd).not.toContain('`');
      expect(cmd).toContain('shrk gen "<template>" <name>');
      expect(cmd).toContain('--var "<name>=<value>"');
      expect(cmd).not.toContain('undefined');
    });
  }

  test('plain values: the exact quoted words', () => {
    expect(buildSuggestedCommand('tpl', { name: 'a b', k: 'v w' })).toBe(
      "shrk gen tpl 'a b' --var 'k=v w' --dry-run --save-plan /tmp/tpl.plan.json",
    );
  });
});

describe('templates scaffold: the asset-preview command', () => {
  test('prints the draft path, quoted only when needed', async () => {
    const root = project({});
    const out = await captureStdout(async () => {
      await templatesScaffoldCommand.run(makeArgs(root, [], { id: 'my.tpl', json: true }));
    });
    const next = (JSON.parse(out) as { nextCommands: string[] }).nextCommands[0]!;
    expect(next).toMatch(/^shrk apply --asset-preview \.sharkcraft\/authoring\/templates\/[a-z0-9.-]+\.draft\.ts --target <path-to-templates\.ts>$/);
  });
});
