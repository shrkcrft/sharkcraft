import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '@shrkcrft/graph';
import { clearPackDiscoveryCache } from '@shrkcrft/packs';
import { parseArgs } from '../command-registry.ts';
import { testsConfirmCommand } from '../commands/tests-confirm.command.ts';
import { testsImpactCommand } from '../commands/tests.command.ts';

/**
 * alpha.33 WP5c part 1, item 6 — the whole path: `tests impact --json` on a fixture with a
 * `testCommands` template, a synthetic Vitest report at the assigned path, then `tests confirm`.
 */

const roots: string[] = [];
afterEach(() => {
  clearPackDiscoveryCache();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const TEMPLATE = {
  id: 'vitest-specs',
  default: true,
  scope: 'specs',
  cwd: 'workspace',
  argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'],
};

function workspace(files: Record<string, string> = {}, base = ''): string {
  const root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-wp5c-cli-')));
  roots.push(root);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([TEMPLATE])} };\n`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    'src/c.spec.ts': "import { a } from './a';\nvoid a;\n",
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    const abs = join(root, base, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

async function capture(fn: () => Promise<number>): Promise<{ exit: number; stdout: string; stderr: string }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stdout += s), true);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stderr += s), true);
  try {
    return { exit: await fn(), stdout, stderr };
  } finally {
    (process.stdout as unknown as { write: typeof out }).write = out;
    (process.stderr as unknown as { write: typeof err }).write = err;
  }
}

const impact = (cwd: string, argv: string[]) =>
  capture(async () => testsImpactCommand.run(parseArgs(['--cwd', cwd, ...argv], { booleanFlags: testsImpactCommand.booleanFlags ?? new Set() })) as Promise<number>);
const confirm = (cwd: string, argv: string[]) =>
  capture(async () => testsConfirmCommand.run(parseArgs(['--cwd', cwd, ...argv], { booleanFlags: testsConfirmCommand.booleanFlags ?? new Set() })) as Promise<number>);

/** A Vitest JSON report for the given spec files (absolute names), started now. */
function vitestReport(root: string, specs: string[], status: 'passed' | 'failed' = 'passed'): string {
  return JSON.stringify({
    numTotalTests: specs.length,
    numPassedTests: status === 'passed' ? specs.length : 0,
    numFailedTests: status === 'failed' ? specs.length : 0,
    numPendingTests: 0,
    numTodoTests: 0,
    startTime: Date.now(),
    success: status === 'passed',
    snapshot: {},
    testResults: specs.map((s) => ({
      name: join(root, s),
      status,
      assertionResults: [{ status, title: 't', fullName: 't', ancestorTitles: [] }],
    })),
  });
}

interface IDoc {
  verdict: string;
  selection: { id: string; workspaceRoot: string; specs: Array<{ path: string; sha1: string }>; dependencyDigest: { files: Array<{ path: string }> } };
  attempt: { id: string; dir: string };
  commands: Array<{ index: number; report: string; argv: string[]; template: string[]; expectedSpecs: string[]; confirmable: boolean }>;
  untrustedTestCommands: Array<{ packageName: string; where: string }>;
}

describe('tests impact -> commands -> report -> tests confirm', () => {
  test('a document from tests impact settles pass, and a report that misses a spec settles fail', async () => {
    const root = workspace();
    buildFullIndex({ projectRoot: root });
    const r = await impact(root, ['--files', 'src/a.ts', '--json']);
    expect(r.exit).toBe(0);
    const doc = JSON.parse(r.stdout) as IDoc;
    expect(doc.selection.workspaceRoot).toBe(root);
    expect(doc.selection.specs.map((s) => s.path)).toEqual(['src/b.spec.ts', 'src/c.spec.ts']);
    expect(doc.selection.dependencyDigest.files.map((f) => f.path)).toEqual(['package.json', 'src/a.ts', 'src/b.ts', 'tsconfig.json']);
    expect(doc.selection.id).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.attempt.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(doc.commands).toHaveLength(1);
    const c = doc.commands[0]!;
    // What `tests confirm` requires of a document: the report path verbatim and absolute in argv.
    expect(c.argv).toContain(`--outputFile=${c.report}`);
    expect(c.template).toContain('--outputFile={report}');
    // The CLI created the attempt directory, and nothing else (no attempt.json).
    expect(statSync(doc.attempt.dir).isDirectory()).toBe(true);
    expect(readdirSync(doc.attempt.dir)).toEqual([]);

    const file = join(root, 'selection.json');
    writeFileSync(file, r.stdout);

    // Nothing has run yet: the assigned report is missing.
    expect((await confirm(root, ['--selection', file, '--json'])).exit).toBe(2);

    writeFileSync(c.report, vitestReport(root, c.expectedSpecs));
    const pass = await confirm(root, ['--selection', file, '--json']);
    expect(pass.exit).toBe(0);
    expect(JSON.parse(pass.stdout)).toMatchObject({ verdict: 'pass', selection: { result: 'pass' }, evidence: { result: 'pass' } });

    // The report no longer names one of the specs the command was to run.
    writeFileSync(c.report, vitestReport(root, ['src/b.spec.ts']));
    const fail = await confirm(root, ['--selection', file, '--json']);
    expect(fail.exit).toBe(1);
    expect(JSON.parse(fail.stdout).execution.missing).toEqual([{ command: 0, spec: 'src/c.spec.ts' }]);

    // A failing test in a spec is a failure.
    writeFileSync(c.report, vitestReport(root, c.expectedSpecs, 'failed'));
    expect((await confirm(root, ['--selection', file, '--json'])).exit).toBe(1);
  });

  test('a selection that has a command with no {report} is a valid analysis that confirm settles not-verified', async () => {
    const root = workspace({
      'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([{ ...TEMPLATE, argv: ['npx', 'vitest', 'run', '{spec}'] }])} };\n`,
    });
    buildFullIndex({ projectRoot: root });
    const r = await impact(root, ['--files', 'src/a.ts', '--json']);
    expect(r.exit).toBe(0);
    const doc = JSON.parse(r.stdout) as IDoc;
    expect(doc.verdict).toBe('pass');
    expect(doc.commands[0]!.confirmable).toBe(false);
    const file = join(root, 'selection.json');
    writeFileSync(file, r.stdout);
    writeFileSync(doc.commands[0]!.report, vitestReport(root, doc.commands[0]!.expectedSpecs));
    expect((await confirm(root, ['--selection', file, '--json'])).exit).toBe(2);
  });

  test('the text names each command, its expected specs, the attempt, the confirm command with the cwd, and the exit-status rule', async () => {
    const root = workspace();
    buildFullIndex({ projectRoot: root });
    const r = await impact(root, ['--files', 'src/a.ts', '--limit', '1']);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain('Targeted test commands: 1');
    expect(r.stdout).toContain('[0] $ cd ');
    expect(r.stdout).toContain('expects 2 spec(s): src/b.spec.ts, … 1 more (all of them in --json)');
    expect(r.stdout).toMatch(/Attempt: [A-Za-z0-9_-]+ \(reports are written under /);
    // No --out: the text names no file and says how to get the document.
    expect(r.stdout).toContain('This text run wrote none: re-run with `--out <file>`');
    expect(r.stdout).not.toContain('--selection');
    expect(r.stdout).toContain('A non-zero exit of a test command is a failure whatever `tests confirm` says');
    expect(r.stdout).toContain('Whole-suite test command (not a targeted one)');
    // Printing the commands created the attempt directory.
    const attempt = /reports are written under (\S+)\)/.exec(r.stdout)![1]!;
    expect(statSync(attempt).isDirectory()).toBe(true);
  });

  test('from a nested package: the selection root is the nested root, and confirm from the parent refuses it', async () => {
    const parent = workspace();
    const nested = join(parent, 'pkgs', 'n');
    for (const [rel, body] of Object.entries({
      'package.json': JSON.stringify({ name: 'nested', private: true }),
      'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([TEMPLATE])} };\n`,
      'src/x.ts': 'export const x = 1;\n',
      'src/x.spec.ts': "import { x } from './x';\nvoid x;\n",
    })) {
      mkdirSync(dirname(join(nested, rel)), { recursive: true });
      writeFileSync(join(nested, rel), body);
    }
    buildFullIndex({ projectRoot: nested });
    const r = await impact(nested, ['--files', 'src/x.ts', '--json']);
    const doc = JSON.parse(r.stdout) as IDoc;
    expect(doc.selection.workspaceRoot).toBe(nested);
    const file = join(nested, 'selection.json');
    writeFileSync(file, r.stdout);
    writeFileSync(doc.commands[0]!.report, vitestReport(nested, ['src/x.spec.ts']));
    expect((await confirm(nested, ['--selection', file, '--json'])).exit).toBe(0);
    const wrong = await confirm(parent, ['--selection', file, '--json']);
    expect(wrong.exit).toBe(2);
    expect(JSON.parse(wrong.stdout).reasons.map((x: { code: string }) => x.code)).toContain('workspace-mismatch');
    // The text of the nested run names the nested root for the confirm command.
    const text = await impact(nested, ['--files', 'src/x.ts']);
    const outFile = join(nested, 'doc.json');
    const withOut = await impact(nested, ['--files', 'src/x.ts', '--out', outFile]);
    expect(withOut.stdout).toContain(`shrk --cwd ${nested} tests confirm --selection ${outFile}`);
    expect(text.stdout).not.toContain('tests confirm --selection');
  });

  test('pack testCommands are listed on stderr and in the JSON; the local ones still make the commands', async () => {
    const root = workspace();
    const packRoot = join(root, 'node_modules/@wp5c/pack');
    mkdirSync(packRoot, { recursive: true });
    writeFileSync(join(packRoot, 'package.json'), JSON.stringify({ name: '@wp5c/pack', version: '0.0.1', sharkcraft: { manifest: './sharkcraft.plugin.mjs' } }));
    writeFileSync(
      join(packRoot, 'sharkcraft.plugin.mjs'),
      `export default { schema: 'sharkcraft.pack/v1', info: { name: '@wp5c/pack', version: '0.0.1' }, testCommands: [], contributions: {} };\n`,
    );
    buildFullIndex({ projectRoot: root });
    const r = await impact(root, ['--files', 'src/a.ts', '--json']);
    const doc = JSON.parse(r.stdout) as IDoc;
    expect(doc.untrustedTestCommands).toMatchObject([{ packageName: '@wp5c/pack', where: 'manifest.testCommands' }]);
    expect(r.stderr).toContain('plane: pack @wp5c/pack: manifest.testCommands ignored');
    expect(doc.commands).toHaveLength(1);
  });

  test('--out: text mode writes a document confirm accepts at the selection stage; with --json the file equals stdout; a directory is refused', async () => {
    const root = workspace();
    buildFullIndex({ projectRoot: root });
    const file = join(root, 'out', 'selection.json');
    mkdirSync(join(root, 'out'));
    const t = await impact(root, ['--files', 'src/a.ts', '--out', file]);
    expect(t.stdout).toContain('Targeted test commands');
    expect(t.stdout).toContain(`tests confirm --selection ${file}`);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as IDoc;
    expect(t.stdout).toContain(doc.attempt.id);
    writeFileSync(doc.commands[0]!.report, vitestReport(root, doc.commands[0]!.expectedSpecs));
    const c = await confirm(root, ['--selection', file, '--json']);
    expect(c.exit).toBe(0);
    expect(JSON.parse(c.stdout).selection.result).toBe('pass');

    const file2 = join(root, 'out', 'two.json');
    const j = await impact(root, ['--files', 'src/a.ts', '--json', '--out', file2]);
    expect(readFileSync(file2, 'utf8')).toBe(j.stdout);

    const dir = await impact(root, ['--files', 'src/a.ts', '--out', join(root, 'out')]);
    expect(dir.exit).toBe(3);
    expect(dir.stderr).toContain('is a directory');
  });
});
