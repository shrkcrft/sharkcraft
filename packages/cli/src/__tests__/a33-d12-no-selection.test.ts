import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '@shrkcrft/graph';
import { clearPackDiscoveryCache } from '@shrkcrft/packs';
import { parseArgs } from '../command-registry.ts';
import { testsImpactCommand } from '../commands/tests.command.ts';

/** alpha.33 D12 through the CLI: `tests impact` on an analysis that cannot pass builds no selection and makes no attempt directory. */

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

function workspace(): string {
  const root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-d12-cli-')));
  roots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([TEMPLATE])} };\n`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.spec.ts': "import { a } from './a';\nvoid a;\n",
    'README.md': '# readme\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  buildFullIndex({ projectRoot: root });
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

describe('D12: tests impact on an analysis that cannot pass', () => {
  test('--json: no selection, attempt or commands; the reason names the class; no attempt directory', async () => {
    const root = workspace();
    const r = await impact(root, ['--json', '--files', 'README.md']);
    expect(r.exit).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc.verdict).toBe('not-verified');
    expect(doc.selection).toBeUndefined();
    expect(doc.attempt).toBeUndefined();
    expect(doc.commands).toBeUndefined();
    expect(doc.selectionUnavailable).toContain('conclusively unverifiable');
    expect(existsSync(join(root, '.sharkcraft', 'reports'))).toBe(false);
  });

  test('text: says no confirmable selection and still prints the whole-suite line', async () => {
    const root = workspace();
    const r = await impact(root, ['--files', 'README.md']);
    expect(r.exit).toBe(2);
    expect(r.stdout).toContain('No confirmable selection: the analysis is conclusively unverifiable');
    expect(r.stdout).not.toContain('Targeted test commands');
    expect(r.stdout).not.toContain('Attempt:');
    expect(r.stdout).toContain('Whole-suite test command');
    expect(existsSync(join(root, '.sharkcraft', 'reports'))).toBe(false);
  });

  test('--out writes the same document with no selection and creates no attempt directory', async () => {
    const root = workspace();
    const out = join(root, 'impact.json');
    const r = await impact(root, ['--json', '--out', out, '--files', 'README.md']);
    expect(r.exit).toBe(2);
    expect(JSON.parse(readFileSync(out, 'utf8')).selection).toBeUndefined();
    expect(existsSync(join(root, '.sharkcraft', 'reports'))).toBe(false);
  });

  test('a pass analysis still makes its selection and attempt directory', async () => {
    const root = workspace();
    const r = await impact(root, ['--json', '--files', 'src/a.ts']);
    expect(r.exit).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.selection.id).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(doc.attempt.dir)).toBe(true);
  });
});
