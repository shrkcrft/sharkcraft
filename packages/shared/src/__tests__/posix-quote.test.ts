import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callerShellWord, quotePosixArg, renderPosixCommand } from '../posix-quote.ts';

/** Run `display` under /bin/sh with printf as the program and return the args it saw. */
function reparse(args: readonly string[]): string[] {
  const line = `printf '%s\\0' ${renderPosixCommand(args)}`;
  const res = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

describe('quotePosixArg', () => {
  test('leaves plain words and options bare', () => {
    expect(quotePosixArg('--noEmit')).toBe('--noEmit');
    expect(quotePosixArg('src/a-b.ts')).toBe('src/a-b.ts');
    expect(quotePosixArg('--include=x')).toBe('--include=x');
  });
  test('quotes the empty string and shell syntax', () => {
    expect(quotePosixArg('')).toBe("''");
    expect(quotePosixArg('a b')).toBe("'a b'");
    expect(quotePosixArg("it's")).toBe("'it'\\''s'");
  });
});

describe('renderPosixCommand (V3.5)', () => {
  const cases: Record<string, string[]> = {
    space: ['npm', 'run', 'test', '--', 'a dir/with space.spec.ts'],
    'single quote': ['x', "it's", "'", "''"],
    'double quote': ['x', 'say "hi"', '"'],
    dollar: ['x', '$HOME', '${PATH}', '$(echo no)', '`echo no`'],
    semicolon: ['x', 'a;b', 'a && b', 'a | b', 'a > b'],
    newline: ['x', 'line1\nline2', '\n', 'trailing\n'],
    glob: ['x', '*', '?.ts', '[a]', '~', '#c'],
    backslash: ['x', 'a\\b', '\\'],
    empty: ['x', ''],
    'dash path': ['x', './-rf', '--', '-n'],
  };
  for (const [name, argv] of Object.entries(cases)) {
    test(`round-trips ${name}`, () => {
      expect(reparse(argv.slice(1))).toEqual(argv.slice(1));
    });
  }
  test('a first word containing = is not an assignment', () => {
    const res = spawnSync('/bin/sh', ['-c', renderPosixCommand(['A=b'])], { encoding: 'utf8' });
    expect(res.status).toBe(127);
  });
});

describe('a leading = (zsh expands =cmd)', () => {
  test('is quoted, and an inner = stays bare', () => {
    expect(quotePosixArg('=ls')).toBe("'=ls'");
    expect(quotePosixArg('--a=b')).toBe('--a=b');
    expect(reparse(['=ls', 'x=y'])).toEqual(['=ls', 'x=y']);
  });
});

describe('callerShellWord', () => {
  test('returns the quoted word for safe text and null for text a command line cannot carry', () => {
    expect(callerShellWord('add a field')).toBe("'add a field'");
    expect(callerShellWord('x\ny')).toBeNull();
    expect(callerShellWord('x\u202ey')).toBeNull();
    expect(callerShellWord('-rf')).toBeNull();
    expect(callerShellWord('--apply')).toBeNull();
    expect(callerShellWord('')).toBeNull();
    expect(callerShellWord('a `b` c')).toBeNull();
  });

  test('a word it returns is ONE argument under /bin/sh and runs nothing', () => {
    for (const task of ['x" ; touch PWN ; "', '$(touch PWN)', "it's a \\ test", 'a-b - c']) {
      const word = callerShellWord(task);
      expect(word).not.toBeNull();
      const res = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${word}`], { encoding: 'utf8', cwd: tmpdir() });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`${task}\0`);
    }
    expect(existsSync(join(tmpdir(), 'PWN'))).toBe(false);
  });
});
