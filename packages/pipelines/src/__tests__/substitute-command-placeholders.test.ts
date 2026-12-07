import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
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

/** The words `/bin/sh` reads from `line` (printf prints one NUL-terminated word per argument). */
function shellWords(line: string): string[] {
  const r = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
  expect(r.status).toBe(0);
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
      '-n',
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

  test('a placeholder where the shell reads a command name is refused', () => {
    expect(refused('<tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor && <tool> run', { tool: 'rm' })).toContain('command name');
    expect(refused('shrk doctor; <tool>', { tool: 'rm' })).toContain('command name');
    expect(refused('X=<name> shrk doctor', { name: 'a' })).toContain('command name');
  });

  test('a placeholder in a word whose text the shell decides is refused', () => {
    expect(refused('echo $HOME/<name>', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo ~/<name>', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo "$X <name>"', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo <name>*', { name: 'a' })).toContain('depends on the shell');
    expect(refused('echo \\"<name>\\"', { name: 'a' })).toContain('depends on the shell');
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

  test('without a task the placeholder is left as written', () => {
    const interp = interpolatePipeline(pipeline, { task: '<task>' });
    expect(interp.steps[0]!.cliCommands[0]).toBe('shrk context --task "<task>"');
    expect(interp.nothingToRun).toEqual([]);
  });
});
