import { realpathSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  parseTestCommandArg,
  TestCommandCwd,
  TestCommandPlaceholder,
  TestCommandScope,
  type ITestCommandArgPart,
  type ITestCommandTemplate,
} from '@shrkcrft/config';
import { renderPosixCommand } from '@shrkcrft/shared';
import type { IRenderTestCommandsInput } from './i-render-test-commands-input.ts';
import { TEST_REPORT_PLACEHOLDER, type ITestCommand } from './tests-selection-contract.ts';
import { MAX_TEST_COMMAND_ARGV_BYTES } from './max-test-command-bytes.ts';
import { TestCommandRefusalCode } from './test-command-refusal-code.ts';
import type { TestCommandRenderResult } from './test-command-render-result.ts';
import { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import { WorkspaceDisplayShell } from './workspace-display-shell.ts';

// C0, DEL, C1, the line/paragraph separators and the bidi controls: none can be part of a path or name a person can read as printed.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Text from the repository, safe to put in a reason: every control character is written as `\uXXXX`. */
function safeText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isUnsafeSpecPath(spec: string): boolean {
  return (
    nodePath.posix.isAbsolute(spec) ||
    nodePath.win32.isAbsolute(spec) ||
    /^[A-Za-z]:/.test(spec) ||
    spec.includes('\\') ||
    spec.split('/').includes('..')
  );
}

class Refusal {
  constructor(
    readonly code: TestCommandRefusalCode,
    readonly reason: string,
  ) {}
}

/**
 * Render a project's selected specs into the command that runs them, from the
 * LOCAL `testCommands` templates. A pure function: it runs and reads nothing.
 *
 * Precedence, for the `specs` scope: the template of the project's executor,
 * then the `default` template, then none: `uncommanded` (`no-template`), never
 * an invented command. When the specs do not fit one command line
 * ({@link MAX_TEST_COMMAND_ARGV_BYTES}) the `project`-scope template is used
 * the same way and `expectedSpecs` still lists every selected spec; with no
 * project template the project is `uncommanded` (`no-project-template`). A
 * selection is never shortened. The bound is measured on the argv with `{report}`
 * left as text (the command's `template`), never on the expanded report path, so
 * the choice between the two templates (which the selection id hashes) does not
 * depend on where the attempt directory is.
 *
 * Values: `{spec}` repeats its element once per spec; `{project}`,
 * `{projectRoot}` and `{report}` give one value each. Paths (`{spec}`,
 * `{projectRoot}`) are relative to the command's cwd. No value is split, so
 * argument boundaries hold. An element that starts with a value that starts
 * with `-` gets `./` in front (a path), or is refused (a project name); a
 * value attached to text (`--include={spec}`) cannot become an option. A
 * newline or other control character in any value or element is refused.
 *
 * `display` is `cd <cwd> && <argv>` for a POSIX shell. Every command gets its
 * `report` path from `reportPathFor`; `confirmable` is true only when the
 * template writes `{report}` (otherwise the run leaves nothing to confirm).
 */
export function renderTestCommands(input: IRenderTestCommandsInput): TestCommandRenderResult {
  const { project } = input;
  const uncommanded = (r: Refusal): TestCommandRenderResult => ({
    ok: false,
    uncommanded: { project: safeText(project.name), code: r.code, reason: r.reason },
  });

  if (CONTROL_CHARS.test(project.name) || (project.executor !== undefined && CONTROL_CHARS.test(project.executor))) {
    return uncommanded(
      new Refusal(
        TestCommandRefusalCode.UnsafeValue,
        `the project name or executor holds a control character (${safeText(JSON.stringify([project.name, project.executor ?? null]))})`,
      ),
    );
  }
  // Real paths: a project directory that is a symlink out of the workspace is outside it.
  const workspace = realOrSelf(nodePath.resolve(input.workspaceRoot));
  const projectRel = nodePath.relative(workspace, realOrSelf(nodePath.resolve(project.absoluteRoot)));
  if (projectRel === '..' || projectRel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(projectRel)) {
    return uncommanded(
      new Refusal(TestCommandRefusalCode.UnsafePath, `the root of ${safeText(project.name)} is not inside the workspace root`),
    );
  }

  // Deduplicated and in code-unit order: a selection is a sorted list (the id hashes it).
  const specs = [...new Set(input.specs)].sort();
  if (specs.length === 0) {
    return uncommanded(new Refusal(TestCommandRefusalCode.NoSpecs, `no spec of ${safeText(project.name)} was selected`));
  }

  const badSpec = specs.find(isUnsafeSpecPath);
  if (badSpec !== undefined) {
    return uncommanded(
      new Refusal(
        TestCommandRefusalCode.UnsafePath,
        `a spec path is absolute, has a ".." segment or a backslash (${safeText(JSON.stringify(badSpec))}): a spec must be a workspace-relative path`,
      ),
    );
  }

  const specsTemplate = pickTemplate(input.templates, project.executor, TestCommandScope.Specs);
  if (specsTemplate === undefined) {
    return uncommanded(
      new Refusal(
        TestCommandRefusalCode.NoTemplate,
        `no testCommands template for ${project.executor !== undefined ? `executor "${safeText(project.executor)}" nor ` : ''}the default, scope "specs"${
          project.executor === undefined ? ' (the project names no test executor)' : ''
        }`,
      ),
    );
  }

  try {
    const whole = build(input, specsTemplate, TestCommandScope.Specs, specs);
    if (bytesOf(whole.template) <= MAX_TEST_COMMAND_ARGV_BYTES) return { ok: true, commands: [whole] };

    const projectTemplate = pickTemplate(input.templates, project.executor, TestCommandScope.Project);
    if (projectTemplate === undefined) {
      return uncommanded(
        new Refusal(
          TestCommandRefusalCode.NoProjectTemplate,
          `${specs.length} selected specs do not fit one command line (more than ${MAX_TEST_COMMAND_ARGV_BYTES} bytes of arguments) and there is no testCommands template of scope "project"`,
        ),
      );
    }
    return { ok: true, commands: [build(input, projectTemplate, TestCommandScope.Project, specs)] };
  } catch (e) {
    if (e instanceof Refusal) return uncommanded(e);
    throw e;
  }
}

function pickTemplate(
  templates: readonly ITestCommandTemplate[],
  executor: string | undefined,
  scope: TestCommandScope,
): ITestCommandTemplate | undefined {
  const inScope = templates.filter((t) => t.scope === scope);
  return (
    (executor !== undefined ? inScope.find((t) => t.executor === executor) : undefined) ??
    inScope.find((t) => t.default === true)
  );
}

function bytesOf(argv: readonly string[]): number {
  return argv.reduce((n, a) => n + Buffer.byteLength(a, 'utf8') + 1, 0);
}

function build(
  input: IRenderTestCommandsInput,
  template: ITestCommandTemplate,
  scope: TestCommandScope,
  specs: readonly string[],
): ITestCommand {
  const { project } = input;
  const cwd = template.cwd === TestCommandCwd.Project ? project.absoluteRoot : nodePath.resolve(input.workspaceRoot);
  const relToCwd = (workspaceRelative: string): string =>
    template.cwd === TestCommandCwd.Project && project.root !== '.'
      ? nodePath.posix.relative(project.root, workspaceRelative)
      : workspaceRelative;
  const projectRoot = template.cwd === TestCommandCwd.Project ? '.' : project.root;

  const parsed = template.argv.map((arg) => {
    const p = parseTestCommandArg(arg);
    if (!p.ok) throw new Error(`testCommands "${template.id}" does not parse (${p.reason}): the config loader should have refused it`);
    return p.parts;
  });
  const writesReport = parsed.some((parts) => parts.some((p) => 'placeholder' in p && p.placeholder === TestCommandPlaceholder.Report));
  const report = input.reportPathFor(input.commandIndex);
  if (report === undefined) {
    throw new Refusal(TestCommandRefusalCode.NoReportPath, `no report path was given for the command of testCommands "${template.id}"`);
  }
  if (!nodePath.isAbsolute(report)) {
    throw new Refusal(
      TestCommandRefusalCode.NoReportPath,
      `the report path for testCommands "${template.id}" is not absolute (${safeText(JSON.stringify(report))}): a relative path would land under the command's cwd`,
    );
  }

  const expandArgv = (reportValue: string | undefined): string[] => {
    const out: string[] = [];
    for (const parts of parsed) {
      const repeats = parts.some((p) => 'placeholder' in p && p.placeholder === TestCommandPlaceholder.Spec);
      if (!repeats) {
        out.push(expand(parts, undefined, reportValue));
        continue;
      }
      for (const spec of specs) out.push(expand(parts, spec, reportValue));
    }
    return out;
  };

  function expand(parts: readonly ITestCommandArgPart[], spec: string | undefined, reportValue: string | undefined): string {
    let out = '';
    parts.forEach((p, at) => {
      if ('text' in p) {
        out += p.text;
        return;
      }
      let value: string;
      let isPath = true;
      switch (p.placeholder) {
        case TestCommandPlaceholder.Spec:
          value = relToCwd(spec!);
          break;
        case TestCommandPlaceholder.Project:
          value = project.name;
          isPath = false;
          break;
        case TestCommandPlaceholder.ProjectRoot:
          value = projectRoot;
          break;
        default:
          value = reportValue!;
      }
      if (CONTROL_CHARS.test(value)) {
        throw new Refusal(
          TestCommandRefusalCode.UnsafeValue,
          `a value for {${p.placeholder}} contains a newline or control character (${safeText(JSON.stringify(value))}): it cannot be put on a command line safely`,
        );
      }
      if (at === 0 && value.startsWith('-')) {
        if (!isPath) {
          throw new Refusal(
            TestCommandRefusalCode.UnsafeProjectName,
            `the project name ${safeText(JSON.stringify(value))} starts with "-" and would read as an option`,
          );
        }
        value = `./${value}`;
      }
      out += value;
    });
    return out;
  }

  const argv = expandArgv(report);
  const bad = [cwd, ...argv].find((e) => CONTROL_CHARS.test(e));
  if (bad !== undefined) {
    throw new Refusal(
      TestCommandRefusalCode.UnsafeValue,
      `an element of the command contains a newline or control character (${safeText(JSON.stringify(bad))})`,
    );
  }
  return {
    index: input.commandIndex,
    project: project.name,
    cwd,
    argv,
    template: writesReport ? expandArgv(TEST_REPORT_PLACEHOLDER) : argv,
    display: `cd ${renderPosixCommand([cwd])} && ${renderPosixCommand(argv)}`,
    displayShell: WorkspaceDisplayShell.Posix,
    scope,
    expectedSpecs: specs,
    templateId: template.id,
    report,
    binary: WorkspaceBinaryCheck.NotChecked,
    confirmable: writesReport,
    ...(writesReport ? {} : { unconfirmableReason: `testCommands "${template.id}" writes no {report}: the run leaves nothing to confirm` }),
  };
}
