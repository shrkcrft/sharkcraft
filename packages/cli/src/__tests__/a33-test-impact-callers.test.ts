import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '@shrkcrft/graph';
import { parseArgs } from '../command-registry.ts';
import { bundleCommand } from '../commands/bundle.command.ts';
import { impactCommand } from '../commands/impact.command.ts';
import { delegateCommand } from '../commands/delegate.command.ts';
import { reviewCommand } from '../commands/review.command.ts';

/** alpha.33 WP4: the callers that inject the test-impact walk, and the consumers' exits and texts. */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function project(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-callers-'));
  roots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    ...extra,
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

async function run(
  handler: { run(a: ReturnType<typeof parseArgs>): Promise<number> | number; booleanFlags?: ReadonlySet<string> },
  argv: string[],
): Promise<{ exit: number; stdout: string }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let stdout = '';
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stdout += s), true);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = () => true;
  try {
    const exit = await handler.run(parseArgs(argv, { booleanFlags: handler.booleanFlags ?? new Set() }));
    return { exit, stdout };
  } finally {
    (process.stdout as unknown as { write: typeof out }).write = out;
    (process.stderr as unknown as { write: typeof err }).write = err;
  }
}

describe('alpha.33 WP4 callers', () => {
  test('review packet --v2 carries the graph walk: the test impact is import-graph, not file-name', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const r = await run(reviewCommand, ['packet', '--v2', '--cwd', root, '--files', 'src/a.ts']);
    const doc = JSON.parse(r.stdout);
    expect(doc.testImpact.analysis.method).toBe('import-graph');
    expect(doc.testImpact.specs.map((s: { path: string }) => s.path)).toEqual(['src/b.spec.ts']);
  });

  test('review packet --v3 carries it too', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const r = await run(reviewCommand, ['packet', '--v3', '--cwd', root, '--files', 'src/a.ts']);
    expect(JSON.parse(r.stdout).v2.testImpact.analysis.method).toBe('import-graph');
  });

  test('impact tests prints the v2 text and exits 0 on a verified result, 2 on an unverified one', async () => {
    const root = project();
    buildFullIndex({ projectRoot: root });
    const ok = await run(impactCommand, ['tests', '--cwd', root, '--files', 'src/a.ts']);
    expect(ok.exit).toBe(0);
    expect(ok.stdout).toContain('Test impact: PASS');
    expect(ok.stdout).toContain('src/b.spec.ts');
    expect(ok.stdout).toContain('Whole-suite test command (not a targeted one)');
    const none = await run(impactCommand, ['tests', '--cwd', project(), '--files', 'src/a.ts']);
    expect(none.exit).toBe(2);
    expect(none.stdout).toContain('NOT VERIFIED');
  });

  test('delegate analyze on a test-impact recipe grounds on the files it is given, through the graph', async () => {
    const root = project({
      'sharkcraft/sharkcraft.config.mjs': `export default ${JSON.stringify({ delegation: { enabled: true, recipes: [{ id: 'ti', mode: 'analysis', groundedOn: 'test-impact' }] } })};\n`,
    });
    buildFullIndex({ projectRoot: root });
    const r = await run(delegateCommand, ['analyze', 'task', '--recipe', 'ti', '--files', 'src/a.ts', '--cwd', root, '--json']);
    expect(r.stdout).toContain('import-graph');
    expect(r.stdout).toContain('src/b.spec.ts');
  });

  function bundleRoot(targets: string[]): string {
    const root = project();
    const dir = join(root, '.sharkcraft', 'bundles', 'bnd');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'bundle.json'),
      JSON.stringify({
        schema: 'sharkcraft.feature-bundle/v1',
        id: 'bnd',
        task: 't',
        status: 'draft',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        plans: [{ name: 'p', templateId: 't', variables: {}, missingVariables: [], file: 'plans/p.json', status: 'saved', expectedTargets: targets }],
        groups: [],
        dependencies: [],
        affectedFiles: [],
        validations: [],
        reports: [],
      }),
    );
    return root;
  }
  const validation = (root: string): { commandsRun: { command: string; passed: boolean; note?: string }[] } => {
    const dir = join(root, '.sharkcraft', 'bundles', 'bnd', 'reports');
    const f = readdirSync(dir).find((x) => x.endsWith('.json'))!;
    return JSON.parse(readFileSync(join(dir, f), 'utf8'));
  };

  test('bundle validate --test-impact: a NOT VERIFIED result is not recorded as passed (with and without --strict); planned targets are not "deleted"', async () => {
    for (const extra of [[], ['--strict']]) {
      const root = bundleRoot(['src/a.ts', 'src/planned-new.ts']);
      buildFullIndex({ projectRoot: root });
      await run(bundleCommand, ['validate', 'bnd', '--cwd', root, '--test-impact', ...extra]);
      const entry = validation(root).commandsRun.find((c) => c.command === 'test-impact')!;
      expect(entry.passed).toBe(false);
      expect(entry.note).toContain('verdict=not-verified');
      expect(entry.note).toContain('input-not-in-graph');
      expect(entry.note).not.toContain('deleted-file-history-unavailable');
    }
  });

  test('bundle validate --test-impact passes on a verified result', async () => {
    const root = bundleRoot(['src/a.ts']);
    buildFullIndex({ projectRoot: root });
    await run(bundleCommand, ['validate', 'bnd', '--cwd', root, '--test-impact']);
    expect(validation(root).commandsRun.find((c) => c.command === 'test-impact')!.passed).toBe(true);
  });
});
