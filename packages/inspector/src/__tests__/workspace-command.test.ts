import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectWorkspace, PackageManager, WorkspaceProfile, type IWorkspaceSummary } from '@shrkcrft/workspace';
import {
  buildWorkspaceCommand,
  expandPackageManagerPlaceholders,
  UNVERIFIED_BINARY_MARK,
  WorkspaceBinaryCheck,
  WorkspaceCommandKind,
  WorkspaceCommandRefusalCode,
  WorkspaceDisplayShell,
  type IWorkspaceCommand,
  type IWorkspaceCommandRequest,
  type WorkspaceCommandResult,
} from '../index.ts';

const SHOW = 'node -e "console.log(JSON.stringify(process.argv.slice(1)))"';
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

/** A repository fixture: root script `show`, a member `@s/a` (script `show`), a `mybin` binary. */
function fixture(files: Record<string, string> = {}, packageManager?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-wcmd-'));
  made.push(root);
  write(
    root,
    'package.json',
    JSON.stringify({
      name: 'root',
      private: true,
      ...(packageManager ? { packageManager } : {}),
      workspaces: ['packages/*'],
      scripts: { show: SHOW, test: SHOW },
    }),
  );
  write(root, 'packages/a/package.json', JSON.stringify({ name: '@s/a', scripts: { show: SHOW } }));
  write(root, 'packages/nameless/package.json', JSON.stringify({ scripts: { show: SHOW } }));
  write(root, 'node_modules/.bin/mybin', `#!/bin/sh\nnode -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"\n`);
  chmodSync(join(root, 'node_modules/.bin/mybin'), 0o755);
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  return root;
}

async function ctx(root: string): Promise<IWorkspaceSummary> {
  return inspectWorkspace({ startDir: root });
}

function built(result: WorkspaceCommandResult): IWorkspaceCommand {
  if (!result.ok) throw new Error(`expected a command, got: ${result.refusal.reason}`);
  return result.command;
}

const script = (name: string, extra: Partial<IWorkspaceCommandRequest> = {}): IWorkspaceCommandRequest => ({
  kind: WorkspaceCommandKind.Script,
  name,
  ...extra,
});
const binary = (name: string, extra: Partial<IWorkspaceCommandRequest> = {}): IWorkspaceCommandRequest => ({
  kind: WorkspaceCommandKind.Binary,
  name,
  ...extra,
});

/** Lockfile (or packageManager field) per manager; the detector finds each. */
const MANAGERS: ReadonlyArray<{
  manager: PackageManager;
  files: Record<string, string>;
  script: string[];
  scriptNoArgs: string[];
  bin: string[];
  member: string[];
  install: string[];
  frozen: string[];
}> = [
  {
    manager: PackageManager.Npm,
    files: { 'package-lock.json': '{}' },
    script: ['npm', 'run', 'show', '--', 'a', '--flag', 'x y'],
    scriptNoArgs: ['npm', 'run', 'show'],
    bin: ['npm', 'exec', '--no', '--', 'mybin', 'a', '--flag'],
    member: ['npm', 'run', 'show', '--workspace=@s/a', '--', 'a', '--flag'],
    install: ['npm', 'install'],
    frozen: ['npm', 'ci'],
  },
  {
    manager: PackageManager.Pnpm,
    files: { 'pnpm-lock.yaml': '' },
    script: ['pnpm', 'run', 'show', 'a', '--flag', 'x y'],
    scriptNoArgs: ['pnpm', 'run', 'show'],
    bin: ['pnpm', 'exec', 'mybin', 'a', '--flag'],
    member: ['pnpm', '--filter=@s/a', 'run', 'show', 'a', '--flag'],
    install: ['pnpm', 'install'],
    frozen: ['pnpm', 'install', '--frozen-lockfile'],
  },
  {
    manager: PackageManager.Yarn,
    files: { 'yarn.lock': '' },
    script: ['yarn', 'run', 'show', 'a', '--flag', 'x y'],
    scriptNoArgs: ['yarn', 'run', 'show'],
    bin: ['yarn', 'exec', 'mybin', 'a', '--flag'],
    member: ['yarn', 'workspace', '@s/a', 'run', 'show', 'a', '--flag'],
    install: ['yarn', 'install'],
    frozen: ['yarn', 'install', '--frozen-lockfile'],
  },
  {
    manager: PackageManager.Bun,
    files: { 'bun.lock': '' },
    script: ['bun', 'run', 'show', 'a', '--flag', 'x y'],
    scriptNoArgs: ['bun', 'run', 'show'],
    bin: ['bun', 'x', 'mybin', 'a', '--flag'],
    member: ['bun', 'run', '--filter', '@s/a', 'show', 'a', '--flag'],
    install: ['bun', 'install'],
    frozen: ['bun', 'install', '--frozen-lockfile'],
  },
];

describe('buildWorkspaceCommand: the semantics table (V3.1)', () => {
  for (const row of MANAGERS) {
    describe(row.manager, () => {
      test('a script with and without arguments', async () => {
        const root = fixture(row.files);
        const ws = await ctx(root);
        expect(ws.packageManager.manager).toBe(row.manager);
        const c = built(buildWorkspaceCommand(ws, script('show', { args: ['a', '--flag', 'x y'] })));
        expect(c.argv).toEqual(row.script);
        expect(c.cwd).toBe(root);
        expect(c.displayShell).toBe(WorkspaceDisplayShell.Posix);
        expect(c.display.startsWith(`cd ${root} && `)).toBe(true);
        expect(built(buildWorkspaceCommand(ws, script('show'))).argv).toEqual(row.scriptNoArgs);
      });
      test('a package binary', async () => {
        const root = fixture(row.files);
        const c = built(buildWorkspaceCommand(await ctx(root), binary('mybin', { args: ['a', '--flag'] })));
        expect(c.argv).toEqual(row.bin);
        expect(c.binary).toBe(WorkspaceBinaryCheck.Verified);
      });
      test('a workspace member', async () => {
        const root = fixture(row.files);
        const c = built(
          buildWorkspaceCommand(await ctx(root), script('show', { member: 'packages/a', args: ['a', '--flag'] })),
        );
        expect(c.argv).toEqual(row.member);
        expect(c.cwd).toBe(root);
      });
      test('install, plain and frozen', async () => {
        const ws = await ctx(fixture(row.files));
        expect(built(buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install })).argv).toEqual(row.install);
        expect(built(buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install, frozen: true })).argv).toEqual(
          row.frozen,
        );
      });
    });
  }

  test('Yarn Berry freezes with --immutable (packageManager field, or .yarnrc.yml)', async () => {
    const byField = await ctx(fixture({ 'yarn.lock': '' }, 'yarn@4.1.0'));
    expect(
      built(buildWorkspaceCommand(byField, { kind: WorkspaceCommandKind.Install, frozen: true })).argv,
    ).toEqual(['yarn', 'install', '--immutable']);
    const byFile = await ctx(fixture({ 'yarn.lock': '', '.yarnrc.yml': 'nodeLinker: node-modules\n' }));
    expect(
      built(buildWorkspaceCommand(byFile, { kind: WorkspaceCommandKind.Install, frozen: true })).argv,
    ).toEqual(['yarn', 'install', '--immutable']);
  });

  test('a repository naming no manager gets npm commands', async () => {
    const ws = await ctx(fixture());
    expect(built(buildWorkspaceCommand(ws, script('test'))).argv).toEqual(['npm', 'run', 'test']);
  });
});

describe('buildWorkspaceCommand: nothing to run, and why (V3.3, V3.4)', () => {
  test('a missing script', async () => {
    const r = buildWorkspaceCommand(await ctx(fixture({ 'package-lock.json': '{}' })), script('typecheck'));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.ScriptMissing);
      expect(r.refusal.reason).toBe('package.json has no "typecheck" script');
    }
  });
  test('a missing binary', async () => {
    const r = buildWorkspaceCommand(await ctx(fixture()), binary('nope'));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.BinaryMissing);
  });
  test('a script that exists only through the prototype chain is missing', async () => {
    const r = buildWorkspaceCommand(await ctx(fixture()), script('constructor'));
    expect(r.ok).toBe(false);
  });
  test('a member without a name, a missing member, a member script that is missing', async () => {
    const ws = await ctx(fixture());
    for (const [member, name, code] of [
      ['packages/nameless', 'show', WorkspaceCommandRefusalCode.MemberUnusable],
      ['packages/none', 'show', WorkspaceCommandRefusalCode.MemberUnusable],
      ['packages/a', 'nope', WorkspaceCommandRefusalCode.ScriptMissing],
      ['../outside', 'show', WorkspaceCommandRefusalCode.InvalidRequest],
    ] as const) {
      const r = buildWorkspaceCommand(ws, script(name, { member }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.refusal.code).toBe(code);
    }
  });
  test('a binary name that is a path or an option is refused', async () => {
    const ws = await ctx(fixture());
    for (const name of ['../x', 'a/b', '-x', '']) {
      const r = buildWorkspaceCommand(ws, binary(name));
      expect(r.ok).toBe(false);
    }
  });
  test('two lockfiles and no packageManager field: no command, ambiguous', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}', 'bun.lock': '' }));
    expect(ws.packageManager.ambiguous).toEqual([PackageManager.Bun, PackageManager.Npm]);
    for (const request of [script('test'), binary('mybin'), { kind: WorkspaceCommandKind.Install }]) {
      const r = buildWorkspaceCommand(ws, request);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.AmbiguousPackageManager);
        expect(r.refusal.reason).toContain('bun and npm');
      }
    }
    expect(expandPackageManagerPlaceholders('<pm-run> test', ws)).toBeUndefined();
    expect(expandPackageManagerPlaceholders('shrk doctor', ws)).toBe('shrk doctor');
  });
  test('the packageManager field settles the conflict', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}', 'bun.lock': '' }, 'npm@10.9.0'));
    expect(built(buildWorkspaceCommand(ws, script('test'))).argv).toEqual(['npm', 'run', 'test']);
  });
});

describe('buildWorkspaceCommand: names read from the repository (N1)', () => {
  async function withMember(name: string, manager: 'npm' | 'pnpm' = 'pnpm'): Promise<IWorkspaceSummary> {
    const lock: Record<string, string> = manager === 'npm' ? { 'package-lock.json': '{}' } : { 'pnpm-lock.yaml': '' };
    const root = fixture({
      ...lock,
      'packages/odd/package.json': JSON.stringify({ name, scripts: { show: SHOW } }),
    });
    return ctx(root);
  }

  test('a member name that would read as an option, a selector or a second line is refused', async () => {
    for (const name of ['--dir=/tmp/evil', '...', 'a...', '...a', '-x', '.hidden', '_x', 'a b', 'a/b', '@s/', 'a\nb', 'a;b', 'a$b', 'a..b']) {
      const r = buildWorkspaceCommand(await withMember(name), script('show', { member: 'packages/odd' }));
      expect({ name, ok: r.ok }).toEqual({ name, ok: false });
      if (!r.ok) expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.UnsafeName);
    }
  });

  test('a valid scoped name, and a legacy upper-case one, are admitted and use the = form', async () => {
    const scoped = built(buildWorkspaceCommand(await withMember('@my-scope/pkg.name_1~x'), script('show', { member: 'packages/odd' })));
    expect(scoped.argv).toEqual(['pnpm', '--filter=@my-scope/pkg.name_1~x', 'run', 'show']);
    const legacy = built(buildWorkspaceCommand(await withMember('Legacy_Name', 'npm'), script('show', { member: 'packages/odd' })));
    expect(legacy.argv).toEqual(['npm', 'run', 'show', '--workspace=Legacy_Name']);
  });

  test('a script name never starts with "-"', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}' }));
    for (const name of ['--help', '-x']) {
      const r = buildWorkspaceCommand(ws, script(name));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.UnsafeName);
    }
  });

  test('a control character in ANY argv element is refused, not only in paths', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}' }));
    for (const args of [['a\nb'], ['a\u0000b'], ['x\ry']]) {
      const r = buildWorkspaceCommand(ws, script('show', { args }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.PathHasNewline);
    }
    expect(buildWorkspaceCommand(ws, script('show', { args: ['tab\tok'] })).ok).toBe(false);
    // The one shared unsafe-text class: C1, separators, bidi and invisible characters too; the reason shows them escaped.
    for (const ch of ['\u0085', '\u2028', '\u202e', '\u2066', '\u200b', '\ufeff']) {
      const r = buildWorkspaceCommand(ws, script('show', { args: [`a${ch}b`] }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.PathHasNewline);
        expect(r.refusal.reason.includes(ch)).toBe(false);
      }
    }
  });
});

describe('buildWorkspaceCommand: a manager without evidence (N3)', () => {
  test('no packageManager field and no lockfile: install and frozen install are refused', async () => {
    const ws = await ctx(fixture());
    expect(ws.packageManager.manager).toBe(PackageManager.Unknown);
    for (const frozen of [false, true]) {
      const r = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install, frozen });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.NoPackageManagerEvidence);
        expect(r.refusal.reason).toContain('no lockfile or packageManager field');
      }
    }
  });

  test('a script still runs, through npm (npm runs package.json scripts without a lockfile)', async () => {
    const ws = await ctx(fixture());
    expect(built(buildWorkspaceCommand(ws, script('test'))).argv).toEqual(['npm', 'run', 'test']);
  });

  test('a bun dependency (the has-bun profile) is not evidence of the manager', async () => {
    const root = fixture({ 'package.json': JSON.stringify({ name: 'b', devDependencies: { '@types/bun': '1' }, scripts: { test: 'true' } }) });
    const ws = await ctx(root);
    expect(ws.profiles).toContain(WorkspaceProfile.HasBun);
    expect(built(buildWorkspaceCommand(ws, script('test'))).argv).toEqual(['npm', 'run', 'test']);
    expect(buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install }).ok).toBe(false);
  });
});

describe('buildWorkspaceCommand: arguments and display (V3.5)', () => {
  test('a path starting with - is written ./-… and a newline is refused', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}' }));
    const c = built(buildWorkspaceCommand(ws, script('test', { paths: ['-weird.spec.ts', 'src/a.spec.ts'] })));
    expect(c.argv).toEqual(['npm', 'run', 'test', '--', './-weird.spec.ts', 'src/a.spec.ts']);
    const r = buildWorkspaceCommand(ws, script('test', { paths: ['a\nb.ts'] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.code).toBe(WorkspaceCommandRefusalCode.PathHasNewline);
  });

  test('display, re-parsed by /bin/sh, gives argv exactly', async () => {
    const ws = await ctx(fixture({ 'package-lock.json': '{}' }));
    // (A newline is refused by the builder, see N1; the quoting helper's own test round-trips one.)
    const awkward = ["it's", 'a b', '$HOME', 'a;b', '"q"', '*', ''];
    const c = built(buildWorkspaceCommand(ws, script('test', { args: awkward })));
    expect(c.argv.slice(4)).toEqual(awkward);
    // Replace the leading `cd <cwd> &&` program with printf so sh prints what it parsed.
    const afterCd = c.display.slice(c.display.indexOf(' && ') + 4);
    const parsed = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${afterCd}`], { encoding: 'utf8' });
    const parts = parsed.stdout.split('\0');
    parts.pop();
    expect(parts).toEqual([...c.argv]);
  });

  test('a cwd with a space is quoted in the cd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk wcmd space-'));
    made.push(root);
    write(root, 'package.json', JSON.stringify({ name: 'r', scripts: { test: 'true' } }));
    const c = built(buildWorkspaceCommand(await ctx(root), script('test')));
    expect(c.display).toBe(`cd '${root}' && npm run test`);
  });
});

describe('buildWorkspaceCommand: binaries (AD-10′)', () => {
  test('found in node_modules/.bin of an ancestor, from a member cwd', async () => {
    const root = fixture({ 'package-lock.json': '{}' });
    const c = built(buildWorkspaceCommand(await ctx(root), binary('mybin', { member: 'packages/a' })));
    expect(c.cwd).toBe(join(root, 'packages/a'));
    expect(c.display.startsWith(`cd ${join(root, 'packages/a')} && `)).toBe(true);
    expect(c.binary).toBe(WorkspaceBinaryCheck.Verified);
  });
  test('Yarn Plug\'n\'Play cannot be checked: printed as unverified, never suppressed', async () => {
    const root = fixture({ 'yarn.lock': '', '.pnp.cjs': '' });
    const c = built(buildWorkspaceCommand(await ctx(root), binary('not-in-bin')));
    expect(c.binary).toBe(WorkspaceBinaryCheck.Unverified);
    expect(c.argv).toEqual(['yarn', 'exec', 'not-in-bin']);
  });
  test('.pnp.cjs does not excuse a missing binary under another manager', async () => {
    const root = fixture({ 'package-lock.json': '{}', '.pnp.cjs': '' });
    expect(buildWorkspaceCommand(await ctx(root), binary('not-in-bin')).ok).toBe(false);
  });
});

describe('expandPackageManagerPlaceholders', () => {
  test('substitutes the run prefix and the bare manager per manager', async () => {
    const expected: Record<string, [string, string]> = {
      npm: ['npm run test', 'npm x'],
      pnpm: ['pnpm run test', 'pnpm x'],
      yarn: ['yarn run test', 'yarn x'],
      bun: ['bun run test', 'bun x'],
    };
    for (const row of MANAGERS) {
      const ws = await ctx(fixture(row.files));
      const [run, bare] = expected[row.manager]!;
      expect(expandPackageManagerPlaceholders('<pm-run> test', ws)).toBe(run);
      expect(expandPackageManagerPlaceholders('<pm> x', ws)).toBe(bare);
    }
  });
  test('a command without a placeholder is returned untouched, workspace unread', () => {
    expect(expandPackageManagerPlaceholders('shrk doctor', undefined)).toBe('shrk doctor');
  });
});

/** Live runs (V3.2): npm and Bun are installed here; pnpm and Yarn are recorded as not run. */
function installed(program: string): boolean {
  return spawnSync(program, ['--version'], { encoding: 'utf8' }).status === 0;
}

describe('buildWorkspaceCommand: live execution (V3.2)', () => {
  const live: ReadonlyArray<{ manager: PackageManager; program: string; files: Record<string, string> }> = [
    { manager: PackageManager.Npm, program: 'npm', files: { 'package-lock.json': '{}' } },
    { manager: PackageManager.Bun, program: 'bun', files: { 'bun.lock': '' } },
  ];
  for (const row of live) {
    const run = installed(row.program) ? test : test.skip;
    run(`${row.manager}: each printed command runs as printed`, async () => {
      const root = fixture(row.files);
      const ws = await ctx(root);
      const args = ['a', '--flag', 'x y', "it's"];
      const requests: IWorkspaceCommandRequest[] = [
        script('show', { args }),
        binary('mybin', { args }),
        script('show', { member: 'packages/a', args: ['a', '--flag'] }),
      ];
      for (const request of requests) {
        const c = built(buildWorkspaceCommand(ws, request));
        // The printed text, through a shell, as a person would paste it.
        const shell = spawnSync('/bin/sh', ['-c', c.display], { encoding: 'utf8' });
        expect(shell.status).toBe(0);
        const out = shell.stdout.trim().split('\n').filter((l) => l.startsWith('[') || l.includes(': ['));
        const printed = out[out.length - 1]!.replace(/^[^[]*(?=\[)/, '');
        expect(JSON.parse(printed)).toEqual(request.args);
        // And the structured form, no shell involved.
        const direct = spawnSync(c.argv[0]!, c.argv.slice(1), { cwd: c.cwd, encoding: 'utf8' });
        expect(direct.status).toBe(0);
      }
    });
  }
  // pnpm and Yarn are not installed where this suite runs: their rows above are
  // construction-tested only (docs/workspace-commands.md, support levels).
});

describe('buildWorkspaceCommand: an unverified binary is printed marked (N2)', () => {
  test('the display of a Yarn PnP binary command carries the mark; argv does not', async () => {
    const root = fixture({ 'yarn.lock': '', '.pnp.cjs': '' });
    const c = built(buildWorkspaceCommand(await ctx(root), binary('eslint', { args: ['.'] })));
    expect(c.binary).toBe(WorkspaceBinaryCheck.Unverified);
    expect(c.display.endsWith(UNVERIFIED_BINARY_MARK)).toBe(true);
    expect(c.argv).toEqual(['yarn', 'exec', 'eslint', '.']);
    // The mark is a comment: the shell still reads the same argv.
    const parsed = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${c.display.slice(c.display.indexOf(' && ') + 4).replace('yarn', 'x')}`], { encoding: 'utf8' });
    expect(parsed.stdout.split('\0').slice(0, -1)).toEqual(['x', 'exec', 'eslint', '.']);
  });

  test('a verified binary carries no mark', async () => {
    const root = fixture({ 'yarn.lock': '' });
    const c = built(buildWorkspaceCommand(await ctx(root), binary('mybin')));
    expect(c.display).not.toContain('not verified');
  });
});
