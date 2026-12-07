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

/** The words `/bin/sh` reads from `line`: the function `p` prints each of its arguments NUL-terminated. */
function shellWords(line: string): string[] {
  const define = 'p() { for a in "$@"; do printf \'%s\\0\' "$a"; done; }; ';
  const r = spawnSync('/bin/sh', ['-c', define + line], { encoding: 'utf8', cwd: sandbox, input: '', timeout: 5000 });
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
      const line = ok('p --task "<task>" end', { task: v });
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
    // An empty value before it does not hide where the word's first character comes from.
    expect(refused('p "<a>"<task>', { a: '', task: '-x' })).toContain('option');
    expect(refused('p <a><b>', { a: '', b: '-x' })).toContain('option');
    expect(refused("p '<a>''<b>'", { a: '', b: '-x' })).toContain('option');
    expect(refused('p "<a>"<b>', { a: '', b: '--cwd=/etc' })).toContain('option');
    expect(ok('p "x<task>"', { task: '-a' })).toBe('p x-a');
    expect(refused('shrk context --task "<task>"', { task: '-x' })).toContain('option');
    expect(ok('shrk gen x --var name=<name>', { name: '-x' })).toBe('shrk gen x --var name=-x');
    expect(ok('shrk context --task=<task>', { task: '-x y' })).toBe("shrk context '--task=-x y'");
  });

  test('a command that is not a plain command line takes no value', () => {
    const cases = [
      'cat <<EOF\nTask: <task>\nEOF',
      'shrk x\r<task>',
      'shrk x\r--task "<task>"',
      'shrk x\u000b<task>',
      'shrk x\u000c<task>',
      'shrk x\u2028<task>',
      'shrk "a\u2029b" <task>',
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
    for (const c of cases) expect(refused(c, { task: 'x' })).toMatch(/not a plain command line|command name|may run its arguments/);
    // The same shapes without a substituted value are copied as written.
    expect(ok('if true; then shrk doctor; fi', { task: 'x' })).toBe('if true; then shrk doctor; fi');
  });

  test('a placeholder where the shell reads a command name is refused', () => {
    expect(refused('<tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor && <tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor; <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('X=<name> shrk doctor', { name: 'a' })).toContain('assignment word');
    expect(refused('A=1 <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('>out <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('2>out <tool> x', { tool: 'rm' })).toContain('command name');
    expect(refused('command <tool>', { tool: 'rm' })).toContain('may run its arguments');
    expect(refused('(<tool>)', { tool: 'rm' })).toMatch(/command name|subshell/);
    expect(refused('shrk doctor | <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor\n<tool>', { tool: 'rm' })).toMatch(/command name|not a plain command line/);
    for (const w of ['env', 'xargs', 'sudo', 'nohup', 'timeout 5']) {
      expect(refused(`${w} <tool> x`, { tool: 'rm' })).toContain('may run its arguments');
    }
    // A redirection written with `&` or `|` is one operator: the word after its target is the command name.
    for (const c of ['2>&1 <tool>', '>&2 <tool>', '>|o <tool>', '<&0 <tool>', '1>&2 <tool>', 'shrk x; 2>&1 <tool>',
      'shrk x && >&2 <tool>', '0<in <tool>', '&>out <tool>', '<in <tool>', 'shrk x |& <tool>']) {
      expect(refused(c, { tool: 'rm' })).toContain('command name');
    }
  });

  test('a value is never an argument of a program that runs its arguments, however the program is written', () => {
    for (const c of ['\\eval <task>', '"eval" <task>', "'xargs' <task>", 'e""val <task>', '\\command <task>', '/usr/bin/env <task>',
      '/usr/bin/sudo x <task>', 'exec <task>', 'let x=<task>', 'trap <task> EXIT', 'source <task>', '. <task>', 'declare -i x=<task>',
      'typeset -i x=<task>', 'printf -v <task> x', 'read <task>', 'test -v <task>', '[ -v <task> ]', 'bash <task>', 'sh -c <task>',
      'setsid <task>', 'ionice <task>', 'busybox <task>', 'su -c <task>', 'shrk\u00a0<task>']) {
      expect(refused(c, { task: 'x' })).toMatch(/may run its arguments|not a plain program name|command name/);
    }
    for (const c of ['{ shrk x <task>; }', 'function f { shrk x <task>; }', 'coproc shrk x <task>', 'shrk x <task>; }']) {
      expect(refused(c, { task: 'x' })).toMatch(/not a plain command line|may run its arguments/);
    }
    // A command substitution or subshell nests a command: the line takes no value.
    for (const c of ['eval $(q) x <task>', 'eval >(q) x <task>', 'eval <(q) x <task>', 'eval `q; q ` x <task>',
      'eval `q | q ` x <task>', '(cd x && shrk y <task>)', 'shrk x $(date) <task>']) {
      expect(refused(c, { task: 'x' })).toMatch(/subshell|command substitution/);
    }
    // zsh built-ins and modifiers, more shells and wrappers, versioned names.
    for (const c of ['print -v <task> x', 'noglob <task>', 'nocorrect <task>', 'integer x <task>', 'emulate -c <task>',
      'vared <task>', '- <task>', 'bash-5.2 <task>', 'zsh5 <task>', 'pwsh <task>', 'taskset 1 <task>', 'fakeroot <task>']) {
      expect(refused(c, { task: 'x' })).toMatch(/may run its arguments|command name/);
    }
    // Every listed program and reserved word, by name (this list is the expectation; the module holds its own).
    const runners = ['.', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'command', 'compgen', 'complete', 'compopt',
      'continue', 'declare', 'dirs', 'disown', 'enable', 'eval', 'exec', 'exit', 'export', 'fc', 'fg', 'getopts', 'hash', 'help',
      'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf', 'pushd', 'read', 'readarray', 'readonly',
      'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'times', 'trap', 'type', 'typeset', 'ulimit', 'umask',
      'unalias', 'unset', 'wait', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'env', 'xargs', 'sudo', 'doas',
      'su', 'runuser', 'pkexec', 'nohup', 'nice', 'ionice', 'timeout', 'stdbuf', 'setsid', 'flock', 'strace', 'ltrace', 'script',
      'parallel', 'busybox', 'watch', 'chroot', 'unshare', 'nsenter', 'caffeinate', 'taskset', 'numactl', 'chrt', 'unbuffer', 'entr',
      'systemd-run', 'fakeroot', 'xvfb-run', 'ash', 'rbash', 'yash', 'posh', 'osh', 'nu', 'pwsh', 'xonsh', 'print', 'noglob',
      'nocorrect', 'integer', 'float', 'emulate', 'vared', 'autoload', 'zmodload', 'sched', 'functions', 'setopt', 'unsetopt',
      'disable', 'repeat', '-'];
    for (const name of runners) expect(refused(`${name} x <task>`, { task: 'v' })).toContain('may run its arguments');
    expect(refused('[ x <task> ]', { task: 'v' })).toMatch(/not a plain program name|may run its arguments/);
    for (const kw of ['!', '[[', '{', 'case', 'coproc', 'do', 'elif', 'else', 'for', 'function', 'if', 'select', 'then', 'time',
      'until', 'while']) {
      expect(refused(`${kw} shrk x <task>`, { task: 'v' })).toContain('not a plain command line');
    }
    for (const kw of ['}', ']]', 'done', 'esac', 'fi', 'in']) {
      expect(refused(`shrk y; ${kw} x <task>`, { task: 'v' })).toMatch(/not a plain command line|may run its arguments/);
    }
    // Plain programs keep their values as arguments.
    expect(ok('cd <repo> && shrk doctor', { repo: '/my repo' })).toBe("cd '/my repo' && shrk doctor");
    expect(ok('shrk x --task <task> | cat', { task: 'a b' })).toBe("shrk x --task 'a b' | cat");
    expect(ok('echo <task>', { task: 'a b' })).toBe("echo 'a b'");
    // Everything that holds no placeholder is copied as written; a reserved word as an argument is text.
    expect(ok('echo $HOME "$PWD" <task>', { task: 'a b' })).toBe('echo $HOME "$PWD" \'a b\'');
    expect(ok("echo '$HOME <task>'", { task: 'a b' })).toBe("echo '$HOME a b'");
    expect(ok('echo if <task>', { task: 'a b' })).toBe("echo if 'a b'");
    expect(ok('shrk x do <task>', { task: 'a b' })).toBe("shrk x do 'a b'");
    // Tabs are blanks.
    expect(ok('shrk\tx\t<task>', { task: 'a b' })).toBe("shrk\tx\t'a b'");
    // Assignment prefixes keep the program ahead; a name starting with `=` is not a plain name (zsh `=cmd`).
    expect(ok('X=1 shrk <task>', { task: 'a b' })).toBe("X=1 shrk 'a b'");
    expect(refused('_X=1 <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('=env <task>', { task: 'v' })).toContain('not a plain program name');
    // `)` separates: the word after it is not an argument of the program before it.
    expect(refused('shrk x) y <task>', { task: 'v' })).toMatch(/subshell|command substitution/);
  });

  test('a redirection operand and arguments after a redirection are words', () => {
    expect(ok('shrk context --task <task> > <name>.log', { task: 'a b', name: 'x y' })).toBe(
      "shrk context --task 'a b' > 'x y.log'",
    );
    expect(ok('shrk x 2>/dev/null --task <task>', { task: 'a b' })).toBe("shrk x 2>/dev/null --task 'a b'");
    expect(ok('shrk x >&2 <task>', { task: 'a b' })).toBe("shrk x >&2 'a b'");
    expect(ok('shrk x &>out <task>', { task: 'a b' })).toBe("shrk x &>out 'a b'");
    expect(ok('shrk x 2>&1 <task>', { task: 'a b' })).toBe("shrk x 2>&1 'a b'");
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
    expect(ok("echo '<constructor>' <task>", { task: 'a b' })).toBe("echo '<constructor>' 'a b'");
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
