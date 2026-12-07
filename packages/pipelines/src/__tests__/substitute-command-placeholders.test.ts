import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { substituteCommandPlaceholders } from '../runtime/substitute-command-placeholders.ts';
import { definePipeline, interpolatePipeline, PipelineStepType, renderPipelineScript } from '../index.ts';

function ok(command: string, values: Record<string, string>): string {
  const r = substituteCommandPlaceholders(command, values);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.command;
}

function refused(command: string, values: Record<string, string>): string {
  const r = substituteCommandPlaceholders(command, values);
  if (r.ok) throw new Error(`not refused: ${r.command}`);
  return r.reason;
}

// The round trip runs the line in a shell: in an empty directory of its own, with no input and a time limit, so a
// regression that let a value through as syntax cannot touch the checkout or hang the run.
const sandbox = mkdtempSync(join(tmpdir(), 'shrk-subst-sh-'));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

/** The words `/bin/sh` reads from `line` (printf prints one NUL-terminated word per argument). */
function shellWords(line: string): string[] {
  const r = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8', cwd: sandbox, input: '', timeout: 5000 });
  expect(r.status).toBe(0);
  expect(readdirSync(sandbox)).toEqual([]);
  return r.stdout.split('\0').slice(0, -1);
}

describe('substituteCommandPlaceholders', () => {
  test('a value is one quoted word, whatever the quoting the pack wrote around the placeholder', () => {
    expect(ok('shrk context --task "<task>"', { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok("shrk context --task '<task>'", { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok('shrk context --task <task>', { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok('shrk gen x --var name=<name>', { name: 'auth' })).toBe('shrk gen x --var name=auth');
    expect(ok('shrk gen x --var "name=<name>"', { name: 'a b' })).toBe("shrk gen x --var 'name=a b'");
  });

  test('several placeholders and plain text in one word become one word', () => {
    expect(ok('shrk apply <repo>/.sharkcraft/plans/<name>-pack.json', { repo: '/my repo', name: 'x' })).toBe(
      "shrk apply '/my repo/.sharkcraft/plans/x-pack.json'",
    );
  });

  test('the rest of the command is copied as written, unknown placeholders included', () => {
    expect(ok('shrk apply <plan.json> --verify && echo <doesNotExist> | cat', { task: 't' })).toBe(
      'shrk apply <plan.json> --verify && echo <doesNotExist> | cat',
    );
    expect(ok('echo <task>  # not checked: <task>', { task: 'a b' })).toBe("echo 'a b'  # not checked: <task>");
  });

  test('shell syntax in a value stays text: the shell reads the value back as one word', () => {
    const values = [
      'add login',
      "it's",
      'a"b',
      '$(touch pwned)',
      '`id`',
      '; rm -rf x',
      '&& echo hi',
      '| cat',
      '$HOME',
      '*',
      '~',
      'x -n',
      '',
      '\\',
      '#x',
      '<task>x',
      '=cmd',
    ];
    for (const v of values) {
      const line = ok(`printf '%s\\0' --task "<task>" end`, { task: v });
      expect(shellWords(line)).toEqual(['--task', v, 'end']);
    }
  });

  test('a value with a line break or another control character is refused, never shown', () => {
    for (const v of ['a\nshrk apply evil.json', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u0085b', 'a\u2028b', 'a\u202eb', 'a\u2066b']) {
      expect(refused('shrk context --task "<task>"', { task: v })).toContain('<task>');
    }
  });

  test('the unsafe class: bidi, zero-width, invisible, tag characters and lone surrogates are refused', () => {
    for (const v of ['a\u061cb', 'a\u200eb', 'a\u200fb', 'a\u200bb', 'a\u2060b', 'a\ufeffb', 'a\u{e0001}b', 'a\ud800b', 'a\udc00b', 'a\tb']) {
      expect(refused('shrk context --task "<task>"', { task: v })).toContain('control or invisible');
    }
    // A well-formed astral character is text.
    expect(ok('shrk context --task "<task>"', { task: 'a\u{1f600}b' })).toBe("shrk context --task 'a\u{1f600}b'");
  });

  test('a value that would open the word with "-" is refused; after a prefix it is text', () => {
    expect(refused('shrk context --task "<task>" --max-tokens 3', { task: '--cwd=/etc' })).toContain('option');
    expect(refused('shrk context --task <task>', { task: '-x' })).toContain('option');
    expect(refused('shrk apply <repo>/p.json', { repo: '-r' })).toContain('option');
    expect(refused("shrk context --task '<task>'", { task: '-x' })).toContain('option');
    expect(refused('shrk context --task "<task>"', { task: '-x' })).toContain('option');
    expect(ok('shrk gen x --var name=<name>', { name: '-x' })).toBe('shrk gen x --var name=-x');
    expect(ok('shrk context --task=<task>', { task: '-x y' })).toBe("shrk context '--task=-x y'");
  });

  test('a command that is not a plain command line takes no value', () => {
    const cases = [
      'cat <<EOF\nTask: <task>\nEOF',
      'cat <<<<task>',
      'cat <<< "<task>"',
      'if true; then shrk x <task>; fi',
      '{ shrk x <task>; }',
      'echo "a\nb" <task>',
      '[[ <task> -eq 1 ]]',
      'echo $(( 1 + <task> ))',
      'eval echo <task>',
      'time shrk x <task>',
      '! shrk x <task>',
      'case x in x) shrk x <task>;; esac',
    ];
    for (const c of cases) expect(refused(c, { task: 'x' })).toMatch(/not a plain command line|command name/);
    // The same shapes without a substituted value are copied as written.
    expect(ok('if true; then shrk doctor; fi', { task: 'x' })).toBe('if true; then shrk doctor; fi');
  });

  test('a placeholder where the shell reads a command name is refused', () => {
    expect(refused('<tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor && <tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor; <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('X=<name> shrk doctor', { name: 'a' })).toContain('command name');
    expect(refused('A=1 <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('>out <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('2>out <tool> x', { tool: 'rm' })).toContain('command name');
    expect(refused('command <tool>', { tool: 'rm' })).toMatch(/not a plain command line|command name/);
    expect(refused('(<tool>)', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor | <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor\n<tool>', { tool: 'rm' })).toMatch(/command name|not a plain command line/);
    for (const w of ['env', 'xargs', 'sudo', 'nohup', 'timeout 5']) {
      expect(refused(`${w} <tool> x`, { tool: 'rm' })).toContain('not a plain command line');
    }
  });

  test('a redirection operand and arguments after a redirection are words', () => {
    expect(ok('shrk context --task <task> > <name>.log', { task: 'a b', name: 'x y' })).toBe(
      "shrk context --task 'a b' > 'x y.log'",
    );
    expect(ok('shrk x 2>/dev/null --task <task>', { task: 'a b' })).toBe("shrk x 2>/dev/null --task 'a b'");
    expect(ok('shrk x >&2 <task>', { task: 'a b' })).toBe("shrk x >&2 'a b'");
    expect(ok('> <name>.log shrk doctor', { name: 'x y' })).toBe("> 'x y.log' shrk doctor");
  });

  test('a placeholder in a word whose text the shell decides is refused', () => {
    expect(refused('echo $HOME/<name>', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo ~/<name>', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo "$X <name>"', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo <name>*', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo \\"<name>\\"', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo <name>\\;', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo "`<name>`"', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo "\\<name>"', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo <name>"abc', { name: 'a' })).toContain('depends on the shell');
    expect(refused("echo <name>'abc", { name: 'a' })).toContain('depends on the shell');
  });

  test('a key is looked up as an own property only', () => {
    expect(ok('echo <constructor> <toString> <task>', { task: 'a b' })).toBe("echo <constructor> <toString> 'a b'");
  });

  test('an unclosed quote leaves its placeholders as written', () => {
    expect(ok('echo "<name>', { name: 'a; b' })).toBe('echo "<name>');
  });
});

describe('interpolatePipeline with a caller value that holds a line break', () => {
  const pipeline = definePipeline({
    id: 'p',
    title: 'P',
    description: 'd',
    steps: [
      { id: 'ctx', type: PipelineStepType.Command, cliCommands: ['shrk context --task "<task>"', 'shrk doctor'] },
    ],
  });

  test('the command is left out and named; the script has no live line from the value', () => {
    const interp = interpolatePipeline(pipeline, { task: 'x"\nshrk apply evil.json\n#' });
    expect(interp.steps[0]!.cliCommands).toEqual(['shrk doctor']);
    expect(interp.nothingToRun).toHaveLength(1);
    expect(interp.nothingToRun[0]).toStartWith('ctx: not shown — the value of <task> holds a line break');
    const script = renderPipelineScript(interp, interp.nothingToRun);
    const live = script.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(live.some((l) => l.includes('evil'))).toBe(false);
  });

  test('a refused command of a skipped optional step is not named', () => {
    const withOptional = definePipeline({
      id: 'o',
      title: 'O',
      description: 'd',
      steps: [{ id: 'opt', type: PipelineStepType.Command, required: false, cliCommands: ['shrk x "<task>"'] }],
    });
    expect(interpolatePipeline(withOptional, { task: 'a\nb' }).nothingToRun).toEqual([]);
    expect(interpolatePipeline(withOptional, { task: 'a\nb', includeOptional: ['opt'] }).nothingToRun).toHaveLength(1);
  });

  test('without a task the placeholder is left as written', () => {
    const interp = interpolatePipeline(pipeline, { task: '<task>' });
    expect(interp.steps[0]!.cliCommands[0]).toBe('shrk context --task "<task>"');
    expect(interp.nothingToRun).toEqual([]);
  });
});
