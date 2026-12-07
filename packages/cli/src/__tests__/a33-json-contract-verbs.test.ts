import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex, GraphStore } from '@shrkcrft/graph';
import { type ICommandHandler, parseArgs } from '../command-registry.ts';
import {
  runGraphCallers,
  runGraphContext,
  runGraphHubs,
  runGraphImporters,
  runGraphImpact,
  runGraphPath,
  runGraphSearch,
} from '../commands/graph-code-subverbs.ts';
import { testsConfirmCommand } from '../commands/tests-confirm.command.ts';
import { testsImpactCommand, testsMissingCommand } from '../commands/tests.command.ts';
import { a33ImpactFixture } from './fixtures/a33-impact-fixture.ts';

const roots: string[] = [];
afterEach(() => {
  delete process.env['SHRK_GRAPH_READ_BUDGET_MS'];
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const TEMPLATE = {
  id: 'vitest-specs',
  default: true,
  scope: 'specs',
  cwd: 'workspace',
  argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'],
};

function commandWorkspace(): string {
  const root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-confirm-contract-')));
  roots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify([TEMPLATE])} };\n`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
    'src/c.ts': 'export const c = 1;\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}


type Run = (args: ReturnType<typeof parseArgs>) => Promise<number>;

interface IVerb {
  readonly name: string;
  readonly run: Run;
  readonly argv: readonly string[];
  /** Removes exactly the fields the contract documents as volatile between two runs on an unchanged tree (none for the graph verbs). */
  readonly normalize?: (stdout: string) => string;
  /** The project to run on: the default is the graph fixture; a verb that needs test commands names its own. */
  readonly fixture?: () => string;
  /** A source file of that project to change for the refresh cases. */
  readonly touch?: string;
}

const BOOLEAN = new Set(['json', 'full', 'no-refresh']);
const P1 = 'packages/p1/src/index.ts';

const handler = (h: ICommandHandler): Run => (args) => Promise.resolve(h.run(args));

/** Every verb whose JSON output or refresh behaviour alpha.33 changed, on the read path `openGraphForRead`. */
const VERBS: readonly IVerb[] = [
  { name: 'graph impact', run: runGraphImpact, argv: ['impact', P1] },
  { name: 'graph impact --full', run: runGraphImpact, argv: ['impact', P1, '--full'] },
  { name: 'graph importers', run: runGraphImporters, argv: ['importers', P1] },
  { name: 'graph callers', run: runGraphCallers, argv: ['callers', 'core'] },
  { name: 'graph search', run: runGraphSearch, argv: ['search', 'core'] },
  { name: 'graph context', run: runGraphContext, argv: ['context', P1] },
  { name: 'graph hubs', run: runGraphHubs, argv: ['hubs'] },
  { name: 'graph path', run: runGraphPath, argv: ['path', 'packages/p3/src/index.ts', P1] },
  {
    name: 'tests impact',
    run: handler(testsImpactCommand),
    argv: ['--files', 'src/a.ts'],
    fixture: commandWorkspace,
    touch: 'src/c.ts',
    // Volatile: the selection's time, the attempt (id and directory) and the report paths of the commands, which embed the attempt.
    normalize: (stdout) => {
      const d = JSON.parse(stdout) as { attempt: { id: string; dir: string }; selection: Record<string, unknown> };
      const { id, dir } = d.attempt;
      delete d.selection['createdAt'];
      delete (d as Record<string, unknown>)['attempt'];
      return JSON.stringify(d).split(dir).join('<attempt-dir>').split(id).join('<attempt-id>');
    },
  },
  { name: 'tests missing', run: handler(testsMissingCommand), argv: ['--files', 'src/a.ts'], fixture: commandWorkspace, touch: 'src/c.ts' },
];

async function call(verb: IVerb, root: string, extra: string[] = []): Promise<{ exit: number; stdout: string; stderr: string }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stdout += s), true);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => ((stderr += s), true);
  try {
    const args = parseArgs(['--cwd', root, ...verb.argv, '--json', ...extra], { booleanFlags: BOOLEAN });
    const exit = await verb.run(args);
    return { exit, stdout, stderr };
  } finally {
    (process.stdout as unknown as { write: typeof out }).write = out;
    (process.stderr as unknown as { write: typeof err }).write = err;
  }
}

/** stdout is exactly one JSON document: it parses whole, as one line. */
function oneDocument(stdout: string): Record<string, unknown> {
  // JSON.parse refuses anything but one document: a notice or a second line on stdout throws.
  const doc = JSON.parse(stdout) as Record<string, unknown>;
  expect(doc !== null && typeof doc === 'object' && !Array.isArray(doc)).toBe(true);
  return doc;
}

/**
 * The index state a document reports: `state` on a graph verb's refusal, `index.state` on a verb with an
 * index object, and, for `tests missing` (which carries only `verdict` and `completeness`), the state its
 * `index-not-current` reason names, after checking that the verdict is not-verified.
 */
function stateOf(doc: Record<string, unknown>): unknown {
  if (typeof doc['state'] === 'string') return doc['state'];
  const index = doc['index'] as { state?: unknown } | undefined;
  if (index !== undefined) return index.state;
  expect(doc['verdict']).toBe('not-verified');
  const reasons = (doc['completeness'] as { reasons: Array<{ code: string; detail: string }> }).reasons;
  const named = reasons.find((r) => r.code === 'index-not-current');
  return /^(?:the index is (\S+?)(?:,| \(|$)|no usable index \((\S+?)\))/.exec(named?.detail ?? '')?.slice(1).find((g) => g !== undefined);
}

function indexed(verb: IVerb): string {
  const root = (verb.fixture ?? a33ImpactFixture)();
  roots.push(root);
  buildFullIndex({ projectRoot: root });
  return root;
}

const later = (): Promise<void> => new Promise((res) => setTimeout(res, 20));

describe('alpha.33 output contract of every changed verb (V7.1-V7.3)', () => {
  for (const verb of VERBS) {
    test(`V7.1: ${verb.name} --json on a current index is one JSON document on stdout and exit 0`, async () => {
      const root = indexed(verb);
      const r = await call(verb, root);
      expect(r.exit).toBe(0);
      const doc = oneDocument(r.stdout);
      // Not an empty answer: the verb found something on this fixture.
      expect(Object.keys(doc).length).toBeGreaterThan(1);
      expect(r.stdout.endsWith('\n')).toBe(true);
      expect(r.stderr).toBe('');
    });

    test(`V7.2: ${verb.name} --json after a change: the refresh notice is on stderr only, stdout is one JSON document`, async () => {
      const root = indexed(verb);
      await later();
      writeFileSync(join(root, verb.touch ?? 'packages/p1/src/util.ts'), 'export const util = 2;\n');
      const r = await call(verb, root);
      expect(r.stderr).toContain('(refreshed, 1 file)');
      expect(r.stdout).not.toContain('refreshed, 1 file');
      oneDocument(r.stdout);
      expect(r.exit).toBe(0);
    });

    test(`V7.3: ${verb.name} --json twice on an unchanged tree is byte-identical${verb.normalize ? ' apart from the documented volatile fields' : ''}`, async () => {
      const root = indexed(verb);
      const one = await call(verb, root);
      const two = await call(verb, root);
      expect(one.exit).toBe(0);
      expect(two.exit).toBe(0);
      const stable = (s: string): string => (verb.normalize ? verb.normalize(s) : s);
      if (verb.name === 'tests impact') {
        // The case must not pass vacuously: a pass analysis with at least one command, whose report path embeds the attempt.
        const d = JSON.parse(one.stdout) as { verdict: string; commands: Array<{ report: string }>; attempt: { id: string } };
        expect(d.verdict).toBe('pass');
        expect(d.commands.length).toBeGreaterThan(0);
        expect(d.commands[0]!.report).toContain(d.attempt.id);
        expect(JSON.parse(two.stdout).attempt.id).not.toBe(d.attempt.id);
      }
      expect(stable(two.stdout)).toBe(stable(one.stdout));
      // A graph verb has no volatile field: its two outputs are the same bytes, unnormalized.
      if (!verb.normalize) expect(two.stdout).toBe(one.stdout);
    });
  }
});

describe('alpha.33 an unusable index is never a pass, in every changed verb (V7.4-V7.6)', () => {
  const ok = (r: { exit: number }): void => {
    expect(r.exit).not.toBe(0);
  };
  for (const verb of VERBS) {
    test(`V7.4: ${verb.name} --json with no index is a document with state missing and a non-zero exit, no stack trace`, async () => {
      const root = (verb.fixture ?? a33ImpactFixture)();
      roots.push(root);
      const r = await call(verb, root);
      ok(r);
      const doc = oneDocument(r.stdout);
      expect(stateOf(doc)).toBe('missing');
      expect(r.stdout).not.toMatch(/\n\s+at \S+/);
    });

    test(`V7.5: ${verb.name} --json on a corrupt store is a document saying so, a non-zero exit, no stack trace`, async () => {
      const root = indexed(verb);
      const ref = new GraphStore(root).current()!;
      const nodesDir = join(ref.dir, 'nodes');
      const file = readdirSync(nodesDir).find((f) => f.endsWith('.jsonl'))!;
      appendFileSync(join(nodesDir, file), '{not json\n');
      const r = await call(verb, root, ['--no-refresh']);
      ok(r);
      const doc = oneDocument(r.stdout);
      expect(stateOf(doc)).toBe('corrupt');
      expect(r.stdout).not.toMatch(/\n\s+at \S+/);
    });

    test(`V7.6: ${verb.name} --json whose refresh cannot finish in time is NOT VERIFIED (exit 2), writes nothing`, async () => {
      const root = indexed(verb);
      await later();
      writeFileSync(join(root, verb.touch ?? 'packages/p1/src/util.ts'), 'export const util = 3;\n');
      const before = new GraphStore(root).current()!.seq;
      process.env['SHRK_GRAPH_READ_BUDGET_MS'] = '1';
      const r = await call(verb, root);
      expect(r.exit).toBe(2);
      const doc = oneDocument(r.stdout);
      expect(stateOf(doc)).toBe('refresh-timed-out');
      expect(new GraphStore(root).current()!.seq).toBe(before);
    });
  }
});

/**
 * `tests confirm` reads files and runs nothing: it has no index and no refresh, so V7.2 and V7.6 do not apply
 * to it (its stderr stays empty, and it has no deadline); V7.1, V7.3 and V7.4-V7.5 (an unusable input) do.
 */
describe('alpha.33 tests confirm output contract (V7.1, V7.3-V7.5)', () => {
  const confirmVerb: IVerb = { name: 'tests confirm', run: handler(testsConfirmCommand), argv: [] };
  const impactVerb = VERBS.find((v) => v.name === 'tests impact')!;

  /** A selection written by `tests impact`, and the report its command was to write. */
  async function selection(root: string): Promise<{ file: string; report: string; specs: string[] }> {
    buildFullIndex({ projectRoot: root });
    const r = await call({ ...impactVerb, argv: ['--files', 'src/a.ts'] }, root);
    const doc = JSON.parse(r.stdout) as { commands: Array<{ report: string; expectedSpecs: string[] }> };
    const file = join(root, 'selection.json');
    writeFileSync(file, r.stdout);
    return { file, report: doc.commands[0]!.report, specs: doc.commands[0]!.expectedSpecs };
  }

  const reportOf = (root: string, specs: string[]): string =>
    JSON.stringify({
      numTotalTests: specs.length,
      numPassedTests: specs.length,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      startTime: Date.now(),
      success: true,
      snapshot: {},
      testResults: specs.map((sp) => ({
        name: join(root, sp),
        status: 'passed',
        assertionResults: [{ status: 'passed', title: 't', fullName: 't', ancestorTitles: [] }],
      })),
    });

  test('V7.1 and V7.3: a passing confirm is one JSON document, exit 0, empty stderr, the same bytes twice', async () => {
    const root = commandWorkspace();
    const sel = await selection(root);
    writeFileSync(sel.report, reportOf(root, sel.specs));
    const one = await call(confirmVerb, root, ['--selection', sel.file]);
    const two = await call(confirmVerb, root, ['--selection', sel.file]);
    expect(one.exit).toBe(0);
    expect(oneDocument(one.stdout)['verdict']).toBe('pass');
    expect(one.stderr).toBe('');
    // No field of the confirm document is volatile: it reads files and carries no time of its own.
    expect(two.stdout).toBe(one.stdout);
  });

  test('V7.4: a report that is missing is NOT VERIFIED (exit 2) as one document, never a pass', async () => {
    const root = commandWorkspace();
    const sel = await selection(root);
    const r = await call(confirmVerb, root, ['--selection', sel.file]);
    expect(r.exit).toBe(2);
    expect(oneDocument(r.stdout)['verdict']).toBe('not-verified');
  });

  test('V7.5: a selection file that is not a selection is NOT VERIFIED (exit 2) as one document, no stack trace', async () => {
    const root = commandWorkspace();
    writeFileSync(join(root, 'selection.json'), '{not json');
    const r = await call(confirmVerb, root, ['--selection', join(root, 'selection.json')]);
    expect(r.exit).toBe(2);
    expect(oneDocument(r.stdout)['verdict']).toBe('not-verified');
    expect(r.stdout).not.toMatch(/\n\s+at \S+/);
  });
});
