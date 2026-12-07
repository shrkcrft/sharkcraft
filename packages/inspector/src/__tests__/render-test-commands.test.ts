/**
 * WP5a — `renderTestCommands`: template precedence (V3.8), a selection too long
 * for one command line (V5.8), argument safety (V18.2), the executor of a
 * project, and a POSIX shell round trip of `display` against `argv`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { TestCommandScope, type ITestCommandTemplate } from '@shrkcrft/config';
import { resolveOwningProject } from '@shrkcrft/workspace';
import type { ITestCommand } from '../tests-selection-contract.ts';
import type { ITestCommandProject } from '../i-test-command-project.ts';
import { MAX_TEST_COMMAND_ARGV_BYTES } from '../max-test-command-bytes.ts';
import { readProjectTestExecutor } from '../read-project-test-executor.ts';
import { renderTestCommands } from '../render-test-commands.ts';
import { TestCommandRefusalCode } from '../test-command-refusal-code.ts';

const WS = '/work/repo';
const project: ITestCommandProject = {
  name: 'lib-a',
  root: 'libs/a',
  absoluteRoot: `${WS}/libs/a`,
  executor: '@nx/vitest:test',
};

const vitestSpecs: ITestCommandTemplate = {
  id: 'vitest-specs',
  executor: '@nx/vitest:test',
  scope: 'specs',
  cwd: 'project',
  argv: ['npx', 'vitest', 'run', '--outputFile={report}', '{spec}'],
};
const vitestProject: ITestCommandTemplate = {
  id: 'vitest-project',
  executor: '@nx/vitest:test',
  scope: 'project',
  cwd: 'project',
  argv: ['npx', 'vitest', 'run', '--outputFile={report}'],
};
const defaultSpecs: ITestCommandTemplate = {
  id: 'default-specs',
  default: true,
  scope: 'specs',
  cwd: 'workspace',
  argv: ['npm', 'test', '--', '--project={project}', '--root={projectRoot}', '{spec}'],
};

function render(over: Partial<Parameters<typeof renderTestCommands>[0]> = {}) {
  return renderTestCommands({
    workspaceRoot: WS,
    project,
    specs: ['libs/a/src/x.spec.ts'],
    templates: [vitestSpecs, vitestProject, defaultSpecs],
    commandIndex: 0,
    reportPathFor: (i) => `/reports/attempt-1/${i}.json`,
    ...over,
  });
}

function commandsOf(r: ReturnType<typeof render>): readonly ITestCommand[] {
  if (!r.ok) throw new Error(`uncommanded: ${r.uncommanded.reason}`);
  return r.commands;
}

describe('V3.8 precedence: executor template, default, none', () => {
  test('the executor template wins over the default', () => {
    const [c] = commandsOf(render());
    expect(c!.templateId).toBe('vitest-specs');
    expect(c!.scope).toBe(TestCommandScope.Specs);
    expect(c!.cwd).toBe(`${WS}/libs/a`);
    expect(c!.argv).toEqual(['npx', 'vitest', 'run', '--outputFile=/reports/attempt-1/0.json', 'src/x.spec.ts']);
  });

  test('another executor takes the default template', () => {
    const [c] = commandsOf(render({ project: { ...project, executor: '@nx/jest:jest' } }));
    expect(c!.templateId).toBe('default-specs');
    expect(c!.cwd).toBe(WS);
    expect(c!.argv).toEqual(['npm', 'test', '--', '--project=lib-a', '--root=libs/a', 'libs/a/src/x.spec.ts']);
  });

  test('a project with no executor takes the default', () => {
    const [c] = commandsOf(render({ project: { ...project, executor: undefined } }));
    expect(c!.templateId).toBe('default-specs');
  });

  test('no executor template and no default: uncommanded, never an invented command', () => {
    const r = render({ templates: [vitestSpecs], project: { ...project, executor: '@nx/jest:jest' } });
    expect(r).toMatchObject({ ok: false, uncommanded: { project: 'lib-a', code: TestCommandRefusalCode.NoTemplate } });
    expect(render({ templates: [] })).toMatchObject({ ok: false, uncommanded: { code: 'no-template' } });
  });

  test('no specs: uncommanded', () => {
    expect(render({ specs: [] })).toMatchObject({ ok: false, uncommanded: { code: 'no-specs' } });
  });
});

describe('command fields', () => {
  test('a command with {report} is confirmable and carries the report; display starts with cd', () => {
    const [c] = commandsOf(render());
    expect(c).toMatchObject({
      project: 'lib-a',
      displayShell: 'posix',
      binary: 'not-checked',
      confirmable: true,
      report: '/reports/attempt-1/0.json',
      expectedSpecs: ['libs/a/src/x.spec.ts'],
      templateId: 'vitest-specs',
    });
    expect(c!.display.startsWith(`cd ${WS}/libs/a && `)).toBe(true);
  });

  test('a command without {report} is not confirmable, and still has its report path assigned', () => {
    let asked = 0;
    const [c] = commandsOf(
      render({ project: { ...project, executor: undefined }, templates: [{ ...defaultSpecs }], reportPathFor: (i) => (asked++, `/reports/attempt-1/${i}.json`) }),
    );
    expect(c!.confirmable).toBe(false);
    expect(c!.unconfirmableReason).toContain('writes no {report}');
    expect(c!.report).toBe('/reports/attempt-1/0.json');
    expect(c!.argv.join(' ')).not.toContain('/reports/');
    expect(c!.template).toEqual(c!.argv);
    expect(asked).toBe(1);
  });

  test('a {report} template with no report path is uncommanded', () => {
    expect(render({ reportPathFor: () => undefined })).toMatchObject({ ok: false, uncommanded: { code: 'no-report-path' } });
  });

  test('the cwd is the workspace for a workspace template; display quotes it', () => {
    const [c] = commandsOf(render({ workspaceRoot: '/work/my repo', project: { ...project, absoluteRoot: '/work/my repo/libs/a', executor: undefined } }));
    expect(c!.display.startsWith("cd '/work/my repo' && ")).toBe(true);
  });
});

describe('V18.2 placeholders and paths', () => {
  const attached: ITestCommandTemplate = {
    id: 'attached',
    default: true,
    scope: 'specs',
    cwd: 'workspace',
    argv: ['runner', '--include={spec}', '{spec}', '--end'],
  };

  test('{spec} repeats its element once per spec, attached and standalone, boundaries kept', () => {
    const [c] = commandsOf(
      render({ templates: [attached], project: { ...project, executor: undefined }, specs: ['a b.spec.ts', 'c.spec.ts'] }),
    );
    expect(c!.argv).toEqual(['runner', '--include=a b.spec.ts', '--include=c.spec.ts', 'a b.spec.ts', 'c.spec.ts', '--end']);
  });

  test('a standalone spec named -x.spec.ts is written ./-x.spec.ts; an attached one is not rewritten', () => {
    const [c] = commandsOf(render({ templates: [attached], project: { ...project, executor: undefined }, specs: ['-x.spec.ts'] }));
    expect(c!.argv).toEqual(['runner', '--include=-x.spec.ts', './-x.spec.ts', '--end']);
    expect(c!.expectedSpecs).toEqual(['-x.spec.ts']);
  });

  test('a standalone spec under cwd=project that starts with - after relativising gets ./', () => {
    const t: ITestCommandTemplate = { ...vitestSpecs, argv: ['t', '{spec}'] };
    const [c] = commandsOf(render({ templates: [t], specs: ['libs/a/-y.spec.ts'] }));
    expect(c!.argv).toEqual(['t', './-y.spec.ts']);
  });

  test('a project name that would stand alone as an option is refused', () => {
    const t: ITestCommandTemplate = { id: 'p', default: true, scope: 'specs', cwd: 'workspace', argv: ['t', '{project}', '{spec}'] };
    expect(render({ templates: [t], project: { ...project, name: '-x', executor: undefined } })).toMatchObject({
      ok: false,
      uncommanded: { code: 'unsafe-project-name' },
    });
  });

  test('a spec with a newline is refused with its reason', () => {
    const r = render({ specs: ['libs/a/x\n.spec.ts'] });
    expect(r).toMatchObject({ ok: false, uncommanded: { code: 'unsafe-value' } });
    if (!r.ok) expect(r.uncommanded.reason).toContain('x\\n.spec.ts');
  });

  test('the shell round trip: display parses back to exactly argv (space, quote, $, backtick, ;, glob)', () => {
    const specs = [
      'libs/a/with space.spec.ts',
      "libs/a/it's.spec.ts",
      'libs/a/$HOME.spec.ts',
      'libs/a/`id`.spec.ts',
      'libs/a/a;b.spec.ts',
      'libs/a/*.spec.ts',
      'libs/a/-lead.spec.ts',
      'libs/a/"dq".spec.ts',
    ];
    const attached: ITestCommandTemplate = { id: 'rt', default: true, scope: 'specs', cwd: 'workspace', argv: ['runner', '--include={spec}', '{spec}'] };
    for (const t of [attached, vitestSpecs]) {
      const [c] = commandsOf(render({ specs, templates: [t], project: { ...project, executor: t.executor } }));
      // `cd <cwd> && printf` with the program replaced: run only the argv part of display.
      const afterCd = c!.display.slice(c!.display.indexOf(' && ') + 4);
      const line = `printf '%s\\0' ${afterCd.slice(afterCd.indexOf(' ') + 1)}`;
      const res = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const seen = res.stdout.split('\0');
      seen.pop();
      expect(seen).toEqual(c!.argv.slice(1));
    }
  });

  test('display cd part round trips for a cwd with a space', () => {
    const [c] = commandsOf(render({ workspaceRoot: "/w/a b's", project: { ...project, absoluteRoot: "/w/a b's/libs/a", executor: undefined } }));
    const res = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${c!.display.slice(3, c!.display.indexOf(' && '))}`], { encoding: 'utf8' });
    expect(res.stdout.split('\0')[0]).toBe("/w/a b's");
  });
});

describe('V5.8 a selection too long for one command line', () => {
  const many = Array.from({ length: 700 }, (_, i) => `libs/a/src/${'d'.repeat(40)}/spec-${i}.spec.ts`);

  test('the choice between the specs and the project template does not depend on the length of the report path', () => {
    const specsAt = (n: number): string[] => Array.from({ length: n }, (_, i) => `libs/a/src/${'x'.repeat(100)}${String(i).padStart(4, '0')}.spec.ts`);
    const scopeWith = (n: number, report: string): string => {
      const r = render({ specs: specsAt(n), reportPathFor: () => report });
      return commandsOf(r)[0]!.scope;
    };
    const short = '/r/0.json';
    const long = `/${'d'.repeat(300)}/0.json`;
    let fits = 1;
    while (scopeWith(fits + 1, short) === 'specs') fits += 1;
    // Just under the bound with the placeholder text: the specs template, however long the path is.
    expect(scopeWith(fits, short)).toBe('specs');
    expect(scopeWith(fits, long)).toBe('specs');
    // One more spec, over the bound: the project template, whatever the path.
    expect(scopeWith(fits + 1, short)).toBe('project');
    expect(scopeWith(fits + 1, long)).toBe('project');
    const a = commandsOf(render({ specs: specsAt(fits), reportPathFor: () => short }))[0]!;
    const b = commandsOf(render({ specs: specsAt(fits), reportPathFor: () => long }))[0]!;
    expect(b.templateId).toBe(a.templateId);
    expect(b.template).toEqual(a.template);
  });

  test('uses the project-scope template with every spec listed, never shortened', () => {
    const r = render({ specs: many });
    const [c] = commandsOf(r);
    expect(c!.scope).toBe(TestCommandScope.Project);
    expect(c!.templateId).toBe('vitest-project');
    expect(c!.expectedSpecs).toEqual([...many].sort());
    expect(c!.argv.join(' ')).not.toContain('spec-1.spec.ts');
  });

  test('with no project template: uncommanded no-project-template', () => {
    const r = render({ specs: many, templates: [vitestSpecs, defaultSpecs] });
    expect(r).toMatchObject({ ok: false, uncommanded: { code: 'no-project-template' } });
  });

  test('the bound is on argv bytes: just under fits, just over does not', () => {
    const t: ITestCommandTemplate = { id: 's', default: true, scope: 'specs', cwd: 'workspace', argv: ['t', '{spec}'] };
    const fits = 'x'.repeat(MAX_TEST_COMMAND_ARGV_BYTES - 'tt'.length - 3);
    const [ok] = commandsOf(render({ templates: [t], project: { ...project, executor: undefined }, specs: [fits] }));
    expect(ok!.scope).toBe(TestCommandScope.Specs);
    expect(
      render({ templates: [t], project: { ...project, executor: undefined }, specs: [`${fits}yyyy`] }),
    ).toMatchObject({ ok: false, uncommanded: { code: 'no-project-template' } });
  });
});

describe('the executor of a project (targets.test.executor of project.json)', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function workspace(files: Record<string, unknown>): string {
    root = mkdtempSync(nodePath.join(tmpdir(), 'shrk-wp5a-exec-'));
    writeFileSync(nodePath.join(root, 'package.json'), JSON.stringify({ name: 'ws' }));
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(nodePath.dirname(nodePath.join(root, rel)), { recursive: true });
      writeFileSync(nodePath.join(root, rel), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return root;
  }
  const executorOf = (ws: string, file: string) => readProjectTestExecutor(resolveOwningProject(ws, file)!);

  test('reads the executor of the test target', () => {
    const ws = workspace({ 'libs/a/project.json': { name: 'a', targets: { test: { executor: '@nx/vitest:test' } } } });
    expect(executorOf(ws, 'libs/a/src/x.spec.ts')).toBe('@nx/vitest:test');
  });

  test('none: a package.json-only project, a project without a test executor, bad JSON, the workspace root', () => {
    const ws = workspace({
      'pkgs/p/package.json': { name: 'p' },
      'libs/b/project.json': { name: 'b', targets: { build: { executor: 'x:y' } } },
      'libs/c/project.json': { name: 'c', targets: { test: { command: 'vitest' } } },
      'libs/d/project.json': '{ not json',
    });
    expect(executorOf(ws, 'pkgs/p/src/x.spec.ts')).toBeUndefined();
    expect(executorOf(ws, 'libs/b/x.spec.ts')).toBeUndefined();
    expect(executorOf(ws, 'libs/c/x.spec.ts')).toBeUndefined();
    expect(executorOf(ws, 'libs/d/x.spec.ts')).toBeUndefined();
    expect(executorOf(ws, 'top.spec.ts')).toBeUndefined();
  });

  test('a project.json wins over a nested package.json: the executor still comes from project.json', () => {
    const ws = workspace({
      'libs/a/project.json': { name: 'a', targets: { test: { executor: '@nx/jest:jest' } } },
      'libs/a/inner/package.json': { name: 'inner' },
    });
    expect(executorOf(ws, 'libs/a/inner/x.spec.ts')).toBe('@nx/jest:jest');
  });
});

describe('containment and untrusted text (security review)', () => {
  const tpl = (cwd: 'workspace' | 'project'): ITestCommandTemplate => ({
    id: 'p', default: true, scope: TestCommandScope.Specs, cwd, argv: ['t', '{spec}'],
  });

  test('an absolute spec, a ".." segment, a backslash and a drive path are refused (unsafe-path), for either cwd', () => {
    for (const spec of ['/etc/passwd', '../../outside.spec.ts', 'libs/a/../../x.spec.ts', 'libs\\a\\x.spec.ts', 'C:/x.spec.ts']) {
      for (const cwd of ['workspace', 'project'] as const) {
        expect(render({ templates: [tpl(cwd)], specs: [spec] })).toMatchObject({
          ok: false,
          uncommanded: { code: TestCommandRefusalCode.UnsafePath },
        });
      }
    }
  });

  test('a project root outside the workspace root is refused', () => {
    expect(render({ project: { ...project, absoluteRoot: '/elsewhere/a', root: 'libs/a' } })).toMatchObject({
      ok: false,
      uncommanded: { code: 'unsafe-path' },
    });
  });

  test('a project name or executor with a newline / ESC never reaches a reason raw', () => {
    const evil = 'x\n$ rm -rf ~ \u001b[31m\u0085\u2028';
    for (const over of [
      { project: { ...project, name: evil }, specs: [] as string[] },
      { project: { ...project, name: evil } },
      { project: { ...project, executor: evil }, templates: [] },
    ]) {
      const r = render(over);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      const text = `${r.uncommanded.project}${r.uncommanded.reason}`;
      expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)).toBe(false);
    }
  });

  test('C1, U+2028/2029 and bidi controls in a spec are refused like a newline', () => {
    // The shared unsafe-text class also covers U+061C, U+200E/F, the zero-width characters and U+FEFF.
    for (const ch of ['\u0085', '\u009b', '\u2028', '\u2029', '\u202e', '\u2066', '\u2069', '\u061c', '\u200e', '\u200f', '\u200b', '\ufeff']) {
      const r = render({ templates: [tpl('workspace')], specs: [`libs/a/x${ch}.spec.ts`] });
      expect(r).toMatchObject({ ok: false, uncommanded: { code: 'unsafe-value' } });
      if (!r.ok) expect(/[\u0080-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(r.uncommanded.reason)).toBe(false);
    }
  });

  test('a spec starting with = is quoted in display (zsh)', () => {
    const [c] = commandsOf(render({ templates: [tpl('workspace')], specs: ['=ls'] }));
    expect(c!.display.endsWith(" t '=ls'")).toBe(true);
  });

  test('a project directory that is a symlink out of the workspace is refused (real paths)', () => {
    const base = mkdtempSync(nodePath.join(tmpdir(), 'shrk-wp5a-link-'));
    try {
      mkdirSync(nodePath.join(base, 'ws', 'libs'), { recursive: true });
      mkdirSync(nodePath.join(base, 'outside'));
      symlinkSync(nodePath.join(base, 'outside'), nodePath.join(base, 'ws', 'libs', 'a'));
      const r = render({
        workspaceRoot: nodePath.join(base, 'ws'),
        project: { ...project, absoluteRoot: nodePath.join(base, 'ws', 'libs', 'a') },
      });
      expect(r).toMatchObject({ ok: false, uncommanded: { code: 'unsafe-path' } });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('{projectRoot} with cwd project is "."; with cwd workspace it is the project root', () => {
    const t = (cwd: 'workspace' | 'project'): ITestCommandTemplate => ({
      id: 'r', default: true, scope: TestCommandScope.Specs, cwd, argv: ['t', '--root={projectRoot}', '{spec}'],
    });
    expect(commandsOf(render({ templates: [t('project')], project: { ...project, executor: undefined } }))[0]!.argv[1]).toBe('--root=.');
    expect(commandsOf(render({ templates: [t('workspace')], project: { ...project, executor: undefined } }))[0]!.argv[1]).toBe('--root=libs/a');
  });
});

describe('the bound, written as literals (30000 bytes of argv, one separator per element)', () => {
  // argv = ['t', spec]: 2 + bytes(spec) + 1.
  const t: ITestCommandTemplate = { id: 's', default: true, scope: TestCommandScope.Specs, cwd: 'workspace', argv: ['t', '{spec}'] };
  const p: ITestCommandTemplate = { id: 'p', default: true, scope: TestCommandScope.Project, cwd: 'workspace', argv: ['t', '--all'] };
  const scopeOf = (specs: string[], templates = [t, p]): string => {
    const r = render({ templates, project: { ...project, executor: undefined }, specs });
    return r.ok ? r.commands[0]!.scope : r.uncommanded.code;
  };
  test('29999 bytes fit, 30000 fit, 30001 take the project template', () => {
    expect(scopeOf(['a'.repeat(29996)])).toBe('specs'); // 29999
    expect(scopeOf(['a'.repeat(29997)])).toBe('specs'); // 30000
    expect(scopeOf(['a'.repeat(29998)])).toBe('project'); // 30001
    expect(scopeOf(['a'.repeat(29998)], [t])).toBe('no-project-template');
  });
  test('bytes, not characters: 14998 two-byte characters (29996 bytes) fit, 14999 (29998) do not', () => {
    expect(scopeOf(['\u00e9'.repeat(14997)])).toBe('specs'); // 2 + 29994 + 1 = 29997
    expect(scopeOf(['\u00e9'.repeat(14998)])).toBe('specs'); // 29999
    expect(scopeOf(['\u00e9'.repeat(14999)])).toBe('project'); // 30001 (14999 characters would fit by length)
    expect(scopeOf(['\u00e9'.repeat(14998) + 'a'])).toBe('specs'); // 30000
  });
});

describe('the report path and the command index', () => {
  const p2: ITestCommandProject = { name: 'lib-b', root: 'libs/b', absoluteRoot: `${WS}/libs/b`, executor: '@nx/vitest:test' };
  const reportAt = (i: number) => `/att/${i}.json`;

  test('two projects with their global indexes get distinct report paths, in argv, report and template', () => {
    const a = commandsOf(render({ commandIndex: 0, reportPathFor: reportAt }))[0]!;
    const b = commandsOf(render({ project: p2, specs: ['libs/b/x.spec.ts'], commandIndex: 1, reportPathFor: reportAt }))[0]!;
    expect([a.index, b.index]).toEqual([0, 1]);
    expect([a.report, b.report]).toEqual(['/att/0.json', '/att/1.json']);
    expect(a.argv).toContain('--outputFile=/att/0.json');
    expect(b.argv).toContain('--outputFile=/att/1.json');
    // The template keeps {report} and is the same for both apart from the specs.
    expect(a.template).toEqual(['npx', 'vitest', 'run', '--outputFile={report}', 'src/x.spec.ts']);
    expect(b.template).toEqual(['npx', 'vitest', 'run', '--outputFile={report}', 'x.spec.ts']);
  });

  test('a command with no {report}: template equals argv, not confirmable with a reason', () => {
    const [c] = commandsOf(render({ project: { ...project, executor: undefined } }));
    expect(c!.template).toEqual(c!.argv);
    expect(c!.unconfirmableReason).toContain('no {report}');
  });

  test('a relative report path is refused', () => {
    for (const rel of ['att/0.json', './0.json', '../0.json']) {
      expect(render({ reportPathFor: () => rel })).toMatchObject({ ok: false, uncommanded: { code: 'no-report-path' } });
    }
  });
});

describe('expectedSpecs are sorted (code-unit order) and deduplicated', () => {
  test('argv and expectedSpecs follow the sorted, unique list', () => {
    const t: ITestCommandTemplate = { id: 's', default: true, scope: TestCommandScope.Specs, cwd: 'workspace', argv: ['t', '{spec}'] };
    const [c] = commandsOf(render({ templates: [t], project: { ...project, executor: undefined }, specs: ['b.spec.ts', 'B.spec.ts', 'a.spec.ts', 'b.spec.ts', '\u00e9.spec.ts'] }));
    expect(c!.expectedSpecs).toEqual(['B.spec.ts', 'a.spec.ts', 'b.spec.ts', '\u00e9.spec.ts']);
    expect(c!.argv).toEqual(['t', 'B.spec.ts', 'a.spec.ts', 'b.spec.ts', '\u00e9.spec.ts']);
  });
});
