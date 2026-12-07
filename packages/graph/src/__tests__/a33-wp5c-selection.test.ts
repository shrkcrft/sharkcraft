import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  analyzeTestImpact,
  attemptDirectory,
  attemptReportPath,
  buildTestImpactSelection,
  computeSelectionId,
  inspectSharkcraft,
  testSelectionWorkspaceRoot,
  type ITestImpact,
} from '@shrkcrft/inspector';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { analyzeTestImpactSelectionReadOnly, createTestImpactGraphSource } from '../query/test-impact-graph-source.ts';
import { GraphQueryApi } from '../query/query-api.ts';

/**
 * alpha.33 WP5c part 1 — `tests impact` produces the confirmable selection: the forward closure,
 * the dependency digest, the attempt, the commands and the numbering.
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const TEMPLATE_DEFAULT = {
  id: 'vitest-specs',
  default: true,
  scope: 'specs',
  cwd: 'workspace',
  argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'],
};

function workspace(files: Record<string, string>, testCommands: unknown[] | null = [TEMPLATE_DEFAULT]): string {
  const root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-wp5c-')));
  roots.push(root);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, scripts: { test: 'bun test' } }),
    ...(testCommands !== null ? { 'sharkcraft/sharkcraft.config.mjs': `export default { testCommands: ${JSON.stringify(testCommands)} };\n` } : {}),
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const sha1 = (root: string, rel: string): string => createHash('sha1').update(readFileSync(join(root, rel))).digest('hex');

async function selectionFor(
  root: string,
  files: string[],
  extra: { attemptId?: string; workspaceRoot?: string } = {},
): Promise<ITestImpact> {
  const inspection = await inspectSharkcraft({ cwd: root });
  const graph = createTestImpactGraphSource({
    projectRoot: root,
    api: GraphQueryApi.fromStore(root),
    index: { state: 'current', behind: 0, lastIndexedAt: null },
  });
  const impact = analyzeTestImpact(inspection, { files, graph });
  return buildTestImpactSelection(impact, {
    inspection,
    graph,
    workspaceRoot: extra.workspaceRoot ?? testSelectionWorkspaceRoot(root),
    ...(extra.attemptId !== undefined ? { attemptId: extra.attemptId } : {}),
  });
}

const BASIC: Record<string, string> = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
  'vitest.config.ts': 'export default {};\n',
  'bun.lock': '# lock\n',
  'packages/p/package.json': JSON.stringify({ name: 'p-pkg' }),
  'packages/p/src/a.ts': 'export const a = 1;\n',
  'packages/p/src/b.ts': "import { a } from './a';\nexport const b = a;\n",
  'packages/p/src/b.spec.ts': "import { b } from './b';\nvoid b;\n",
  'packages/p/src/unrelated.ts': 'export const u = 1;\n',
};

describe('GraphQueryApi.forwardClosure', () => {
  test('is the reverse walk run the other way: imports, transitively, with cycles and a depth limit', () => {
    const root = workspace(
      {
        'src/s.spec.ts': "import { b } from './b';\nvoid b;\n",
        'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
        'src/a.ts': "import { b } from './b';\nexport const a = 1;\nvoid b;\n",
        'src/other.ts': "import { a } from './a';\nexport const o = a;\n",
      },
      null,
    );
    buildFullIndex({ projectRoot: root });
    const api = GraphQueryApi.fromStore(root);
    const spec = api.findFile('src/s.spec.ts')!;
    const fwd = api.forwardClosure([spec]);
    expect([...fwd.reached.keys()].sort()).toEqual(['file:src/a.ts', 'file:src/b.ts']);
    expect(fwd.reached.get('file:src/b.ts')?.distance).toBe(1);
    expect(fwd.reached.get('file:src/a.ts')?.distance).toBe(2);
    expect(api.forwardClosure([spec], { maxDepth: 1 }).depthLimited).toBe(true);
    // The reverse direction is untouched: the importers of a.ts, not its imports.
    const rev = api.reverseClosure([api.findFile('src/a.ts')!]);
    expect([...rev.reached.keys()].sort()).toEqual(['file:src/b.ts', 'file:src/other.ts', 'file:src/s.spec.ts']);
  });
});

describe('the selection of tests impact', () => {
  test('specs and digest: fingerprints of the generation, the forward closure and the configuration inputs', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    const r = await selectionFor(root, ['packages/p/src/a.ts'], { attemptId: 'att_1-A' });
    const sel = r.selection!;
    expect(sel.id).toMatch(/^[0-9a-f]{64}$/);
    expect(sel.workspaceRoot).toBe(root);
    expect(sel.generation.length).toBeGreaterThan(0);
    expect(sel.specs).toEqual([{ path: 'packages/p/src/b.spec.ts', sha1: sha1(root, 'packages/p/src/b.spec.ts') }]);
    const digest = sel.dependencyDigest.files;
    expect(digest.map((f) => f.path)).toEqual(
      ['bun.lock', 'package.json', 'packages/p/package.json', 'packages/p/src/a.ts', 'packages/p/src/b.ts', 'tsconfig.json', 'vitest.config.ts'].sort(),
    );
    for (const f of digest) expect(f.sha1).toBe(sha1(root, f.path));
    // The id is computeSelectionId over the document's own fields.
    expect(
      computeSelectionId({
        workspaceRoot: sel.workspaceRoot,
        generation: sel.generation,
        verdict: r.verdict,
        completenessStatus: r.completeness.status,
        specs: sel.specs,
        dependencyFiles: digest,
        commands: r.commands!,
      }),
    ).toBe(sel.id);
  });

  test('the attempt and the commands: absolute report path in argv, template with {report}, report from attemptReportPath', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    const r = await selectionFor(root, ['packages/p/src/a.ts'], { attemptId: 'att_1-A' });
    const { attempt, commands } = r;
    expect(attempt!.id).toBe('att_1-A');
    expect(attempt!.dir).toBe(attemptDirectory(root, r.selection!.id, 'att_1-A'));
    expect(commands!).toHaveLength(1);
    const c = commands![0]!;
    expect(c.index).toBe(0);
    expect(c.report).toBe(attemptReportPath(attempt!.dir, 0));
    expect(c.argv).toContain(`--outputFile=${c.report}`);
    expect(c.template).toContain('--outputFile={report}');
    expect(c.confirmable).toBe(true);
    expect(c.expectedSpecs).toEqual(['packages/p/src/b.spec.ts']);
    // The analysis itself is the WP4 result.
    expect(r.verdict).toBe('pass');
    expect(r.untrustedTestCommands).toEqual([]);
    // The builder creates nothing.
    expect(existsSync(join(root, '.sharkcraft', 'reports'))).toBe(false);
  });

  test('the attempt id and the attempt directory do not change the selection id or the commands template', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    const short = await selectionFor(root, ['packages/p/src/a.ts'], { attemptId: 'a' });
    const long = await selectionFor(root, ['packages/p/src/a.ts'], { attemptId: 'b'.repeat(200) });
    expect(long.attempt!.dir.length).toBeGreaterThan(short.attempt!.dir.length + 150);
    expect(long.selection!.id).toBe(short.selection!.id);
    expect(long.commands![0]!.template).toEqual(short.commands![0]!.template);
    expect(long.commands![0]!.argv).not.toEqual(short.commands![0]!.argv);
  });

  test('commands are numbered in print order: a project with no command consumes no index', async () => {
    const root = workspace(
      {
        'tsconfig.json': '{}',
        'packages/aa/package.json': JSON.stringify({ name: 'aa-nocmd' }),
        'packages/aa/src/x.spec.ts': "import { x } from '../../../shared/x';\nvoid x;\n",
        'packages/bb/project.json': JSON.stringify({ name: 'bb', targets: { test: { executor: '@nx/vitest:test' } } }),
        'packages/bb/src/y.spec.ts': "import { x } from '../../../shared/x';\nvoid x;\n",
        'packages/cc/project.json': JSON.stringify({ name: 'cc', targets: { test: { executor: '@nx/vitest:test' } } }),
        'packages/cc/src/z.spec.ts': "import { x } from '../../../shared/x';\nvoid x;\n",
        'shared/x.ts': 'export const x = 1;\n',
      },
      [{ ...TEMPLATE_DEFAULT, id: 'nx-vitest', default: undefined, executor: '@nx/vitest:test', cwd: 'project' }],
    );
    buildFullIndex({ projectRoot: root });
    const r = await selectionFor(root, ['shared/x.ts']);
    expect(r.commands!.map((c) => [c.index, c.project])).toEqual([
      [0, 'bb'],
      [1, 'cc'],
    ]);
    expect(r.uncommanded!.map((u) => [u.project, u.code])).toEqual([['aa-nocmd', 'no-template']]);
    expect(r.commands!.map((c) => c.report)).toEqual([attemptReportPath(r.attempt!.dir, 0), attemptReportPath(r.attempt!.dir, 1)]);
    // Every selected spec is still in the selection; nothing assigns the uncommanded project's.
    expect(r.selection!.specs.map((s) => s.path)).toContain('packages/aa/src/x.spec.ts');
  });

  test('a template that writes no {report} gives a command that is not confirmable, with its report path assigned', async () => {
    const root = workspace(BASIC, [{ ...TEMPLATE_DEFAULT, argv: ['npx', 'vitest', 'run', '{spec}'] }]);
    buildFullIndex({ projectRoot: root });
    const r = await selectionFor(root, ['packages/p/src/a.ts']);
    const c = r.commands![0]!;
    expect(c.confirmable).toBe(false);
    expect(c.unconfirmableReason).toContain('writes no {report}');
    expect(c.report).toBe(attemptReportPath(r.attempt!.dir, 0));
  });

  test('no testCommands at all: no command, every project uncommanded, the selection still made', async () => {
    const root = workspace(BASIC, null);
    buildFullIndex({ projectRoot: root });
    const r = await selectionFor(root, ['packages/p/src/a.ts']);
    expect(r.commands).toEqual([]);
    expect(r.uncommanded).toMatchObject([{ code: 'no-template' }]);
    expect(r.selection!.specs).toHaveLength(1);
  });

  test('no selection without a graph, or when the analysis root is not the workspace root', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    const inspection = await inspectSharkcraft({ cwd: root });
    // A walk-less analysis is never `pass`; the verdict is forced here to reach the builder's own graph guard.
    const noWalk = analyzeTestImpact(inspection, { files: ['packages/p/src/a.ts'] });
    expect(noWalk.verdict).toBe('not-verified');
    const none = buildTestImpactSelection({ ...noWalk, verdict: 'pass' }, { inspection, graph: undefined, workspaceRoot: root });
    expect(none.selection).toBeUndefined();
    expect(none.selectionUnavailable).toContain('no code-graph walk');
    const other = await selectionFor(root, ['packages/p/src/a.ts'], { workspaceRoot: join(root, 'packages', 'p') });
    expect(other.selection).toBeUndefined();
    expect(other.selectionUnavailable).toContain('not the workspace root');
  });

  test('a changed spec the generation does not have cannot be pinned: no selection, not a guessed hash', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    // A sibling spec written after the index exists on disk but is not in the generation.
    writeFileSync(join(root, 'packages/p/src/a.spec.ts'), 'void 0;\n');
    const r = await selectionFor(root, ['packages/p/src/a.ts']);
    expect(r.selection).toBeUndefined();
    // The analysis saw the tree move, so it is not verified and no selection is attempted at all.
    expect(r.selectionUnavailable).toContain('temporarily unavailable');
    // Were the verdict pass, the pinning guard still refuses a spec the generation does not have.
    const inspection = await inspectSharkcraft({ cwd: root });
    const graph = createTestImpactGraphSource({ projectRoot: root, api: GraphQueryApi.fromStore(root), index: { state: 'current', behind: 0, lastIndexedAt: null } });
    const forced = { ...analyzeTestImpact(inspection, { files: ['packages/p/src/a.ts'], graph }), verdict: 'pass' as const };
    const pinned = buildTestImpactSelection(forced, { inspection, graph, workspaceRoot: testSelectionWorkspaceRoot(root) });
    expect(pinned.selection).toBeUndefined();
    expect(pinned.selectionUnavailable).toContain('not in the analyzed generation');
  });

  test('the MCP path returns the attempt data and creates no directory', async () => {
    const root = workspace(BASIC);
    buildFullIndex({ projectRoot: root });
    const inspection = await inspectSharkcraft({ cwd: root });
    const r = analyzeTestImpactSelectionReadOnly(inspection, { files: ['packages/p/src/a.ts'] }, testSelectionWorkspaceRoot(root));
    expect(r.selection?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(r.attempt?.dir).toBe(attemptDirectory(root, r.selection!.id, r.attempt!.id));
    expect(r.commands).toHaveLength(1);
    expect(existsSync(r.attempt!.dir)).toBe(false);
    expect(existsSync(join(root, '.sharkcraft', 'reports'))).toBe(false);
  });

  describe('a digest input that is a symbolic link out of the workspace makes the selection unavailable', () => {
    const outsideFile = (body: string): string => {
      const dir = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-wp5c-ext-')));
      roots.push(dir);
      writeFileSync(join(dir, 'f'), body);
      return join(dir, 'f');
    };
    const unavailable = async (root: string): Promise<ITestImpact> => {
      buildFullIndex({ projectRoot: root });
      return selectionFor(root, ['packages/p/src/a.ts']);
    };
    test('the lockfile', async () => {
      const root = workspace({ ...BASIC, 'bun.lock': 'x' });
      rmSync(join(root, 'bun.lock'));
      symlinkSync(outsideFile('secret'), join(root, 'bun.lock'));
      const r = await unavailable(root);
      expect(r.selection).toBeUndefined();
      expect(r.selectionUnavailable).toContain('dependency-outside-workspace: bun.lock');
    });
    test('a package.json on the path', async () => {
      const root = workspace(BASIC);
      rmSync(join(root, 'packages/p/package.json'));
      symlinkSync(outsideFile('{"name":"x"}'), join(root, 'packages/p/package.json'));
      const r = await unavailable(root);
      expect(r.selection).toBeUndefined();
      expect(r.selectionUnavailable).toContain('dependency-outside-workspace: packages/p/package.json');
    });
    test('a file of the forward closure', async () => {
      const root = workspace({ ...BASIC, 'packages/p/src/ext.ts': 'export const e = 1;\n', 'packages/p/src/b.ts': "import { a } from './a';\nimport { e } from './ext';\nexport const b = a + e;\n" });
      rmSync(join(root, 'packages/p/src/ext.ts'));
      symlinkSync(outsideFile('export const e = 2;\n'), join(root, 'packages/p/src/ext.ts'));
      const r = await unavailable(root);
      expect(r.selection).toBeUndefined();
      expect(r.selectionUnavailable).toContain('dependency-outside-workspace');
    });
  });

  describe('the digest build: one probe per ancestor directory, one containment guard', () => {
    const TWO: Record<string, string> = {
      ...BASIC,
      'packages/p/project.json': JSON.stringify({ name: 'pp' }),
      'packages/p/src/deep/sub/c.ts': 'export const c = 3;\n',
      'packages/p/src/deep/sub/c.spec.ts': "import { c } from './c';\nvoid c;\n",
      'packages/p/src/b.ts': "import { a } from './a';\nimport { c } from './deep/sub/c';\nexport const b = a + c;\n",
    };
    const EXPECTED = [
      'bun.lock',
      'package.json',
      'packages/p/package.json',
      'packages/p/project.json',
      'packages/p/src/a.ts',
      'packages/p/src/b.ts',
      'packages/p/src/deep/sub/c.ts',
      'tsconfig.json',
      'vitest.config.ts',
    ];

    test('two specs under one project: each package.json and project.json once, files and SHA-1s as the unmemoised walk gave them', async () => {
      const root = workspace(TWO);
      buildFullIndex({ projectRoot: root });
      const r = await selectionFor(root, ['packages/p/src/a.ts', 'packages/p/src/deep/sub/c.ts']);
      const sel = r.selection!;
      expect(sel.specs.map((s) => s.path)).toEqual(['packages/p/src/b.spec.ts', 'packages/p/src/deep/sub/c.spec.ts']);
      const digest = sel.dependencyDigest.files;
      expect(JSON.stringify(digest)).toBe(JSON.stringify(EXPECTED.map((path) => ({ path, sha1: sha1(root, path) }))));
      expect(digest.filter((f) => f.path.endsWith('package.json') || f.path.endsWith('project.json')).map((f) => f.path)).toEqual([
        'package.json',
        'packages/p/package.json',
        'packages/p/project.json',
      ]);
      // The id is the hash of exactly those bytes.
      expect(
        computeSelectionId({
          workspaceRoot: sel.workspaceRoot,
          generation: sel.generation,
          verdict: r.verdict,
          completenessStatus: r.completeness.status,
          specs: sel.specs,
          dependencyFiles: EXPECTED.map((path) => ({ path, sha1: sha1(root, path) })),
          commands: r.commands!,
        }),
      ).toBe(sel.id);
    });

    test('a symlinked directory out of the workspace on the closure still makes the selection unavailable', async () => {
      const root = workspace(TWO);
      const outDir = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-wp5c-extdir-')));
      roots.push(outDir);
      writeFileSync(join(outDir, 'c.ts'), 'export const c = 4;\n');
      rmSync(join(root, 'packages/p/src/deep'), { recursive: true });
      symlinkSync(outDir, join(root, 'packages/p/src/deep'));
      // The importer resolves './deep/sub/c' no more; point it at the linked directory's file.
      writeFileSync(join(root, 'packages/p/src/b.ts'), "import { a } from './a';\nimport { c } from './deep/c';\nexport const b = a + c;\n");
      buildFullIndex({ projectRoot: root });
      const r = await selectionFor(root, ['packages/p/src/a.ts']);
      expect(r.selection).toBeUndefined();
      expect(r.selectionUnavailable).toContain('dependency-outside-workspace: packages/p/src/deep/c.ts');
    });

    test('a plain subdirectory below a directory link out of the workspace is outside too', async () => {
      const root = workspace(TWO);
      const outDir = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'shrk-a33-wp5c-extdir-')));
      roots.push(outDir);
      mkdirSync(join(outDir, 'subdir'));
      writeFileSync(join(outDir, 'subdir/c.ts'), 'export const c = 4;\n');
      rmSync(join(root, 'packages/p/src/deep'), { recursive: true });
      symlinkSync(outDir, join(root, 'packages/p/src/deep'));
      writeFileSync(join(root, 'packages/p/src/b.ts'), "import { a } from './a';\nimport { c } from './deep/subdir/c';\nexport const b = a + c;\n");
      buildFullIndex({ projectRoot: root });
      const r = await selectionFor(root, ['packages/p/src/a.ts']);
      expect(r.selection).toBeUndefined();
      expect(r.selectionUnavailable).toContain('dependency-outside-workspace: packages/p/src/deep/subdir/c.ts');
    });
  });

  test('survivors: the digest omits the specs, lists project.json on the path, and a not-verified verdict builds no selection; attempt.createdAt is the build time', async () => {
    const root = workspace({ ...BASIC, 'packages/p/project.json': JSON.stringify({ name: 'pp', targets: { test: { executor: '@nx/vitest:test' } } }) }, [
      { ...TEMPLATE_DEFAULT, default: undefined, executor: '@nx/vitest:test' },
    ]);
    buildFullIndex({ projectRoot: root });
    const inspection = await inspectSharkcraft({ cwd: root });
    const graph = createTestImpactGraphSource({ projectRoot: root, api: GraphQueryApi.fromStore(root), index: { state: 'current', behind: 0, lastIndexedAt: null } });
    const impact = analyzeTestImpact(inspection, { files: ['packages/p/src/a.ts'], graph });
    const now = new Date('2030-01-02T03:04:05.000Z');
    const input = { inspection, graph, workspaceRoot: testSelectionWorkspaceRoot(root), now, attemptId: 'x1' };
    const pass = buildTestImpactSelection(impact, input);
    const paths = pass.selection!.dependencyDigest.files.map((f) => f.path);
    expect(paths).toContain('packages/p/project.json');
    expect(paths).not.toContain('packages/p/src/b.spec.ts');
    expect(pass.attempt!.createdAt).toBe(now.toISOString());
    expect(pass.selection!.createdAt).toBe(now.toISOString());
    const nv = buildTestImpactSelection({ ...impact, verdict: 'not-verified' }, input);
    expect(nv.selection).toBeUndefined();
    expect(nv.attempt).toBeUndefined();
    expect(nv.commands).toBeUndefined();
  });
});
