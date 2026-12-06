import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { OWN_MAINTENANCE_COMMAND_LEDGER } from './own-maintenance-command-ledger.ts';

const ROOT = resolve(import.meta.dir, '../../../..');
const PACKAGES = join(ROOT, 'packages');

/**
 * A literal `bun …` command: the word `bun` followed by a space or a backtick,
 * or `bunx`. The word may follow an ESCAPED newline or tab inside a string
 * (`'a\nbun test'`): in source text the character before `bun` is then the
 * `n` of `\n`, so a plain word boundary would not see it. A path or an
 * identifier (`./bun`, `my-bun `, `x.bun `) is not a command.
 */
const BUN_COMMAND = /(?:(?<![A-Za-z0-9_\-./:])|(?<=\\[nt]))bun(?:x\b|[ `])/;

function sourceFiles(): string[] {
  const out: string[] = [];
  for (const pkg of readdirSync(PACKAGES)) {
    const walk = (dir: string): void => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const full = join(dir, name);
        if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue;
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name)) out.push(full);
      }
    };
    walk(join(PACKAGES, pkg, 'src'));
  }
  return out.sort();
}

/** A line that is only a comment is documentation, not a printed command. */
function isCommentLine(line: string): boolean {
  return /^\s*(?:\/\/|\*|\/\*)/.test(line);
}

interface IFinding {
  readonly file: string;
  readonly lineNo: number;
  readonly text: string;
}

function findings(): IFinding[] {
  const out: IFinding[] = [];
  for (const abs of sourceFiles()) {
    const file = relative(ROOT, abs).split('\\').join('/');
    readFileSync(abs, 'utf8')
      .split('\n')
      .forEach((text, i) => {
        if (BUN_COMMAND.test(text) && !isCommentLine(text)) out.push({ file, lineNo: i + 1, text });
      });
  }
  return out;
}

describe('literal bun command ledger (V3.7)', () => {
  const found = findings();

  test('every literal `bun …` command string is in the ledger', () => {
    const unledgered = found.filter(
      (f) => !OWN_MAINTENANCE_COMMAND_LEDGER.some((e) => e.file === f.file && f.text.includes(e.needle)),
    );
    expect(unledgered.map((f) => `${f.file}:${f.lineNo}: ${f.text.trim()}`)).toEqual([]);
  });

  test('every ledger entry still matches a string in its file', () => {
    const stale = OWN_MAINTENANCE_COMMAND_LEDGER.filter(
      (e) => !found.some((f) => f.file === e.file && f.text.includes(e.needle)),
    );
    expect(stale.map((e) => `${e.file}: ${e.needle}`)).toEqual([]);
  });

  test('every entry carries its reason', () => {
    for (const e of OWN_MAINTENANCE_COMMAND_LEDGER) expect(e.why.length).toBeGreaterThan(10);
  });

  test('the scan catches a literal after an escaped newline inside a string (B3)', () => {
    const src = String.raw`process.stdout.write('shrk check boundaries\nbun test\n');`;
    expect(BUN_COMMAND.test(src)).toBe(true);
    expect(BUN_COMMAND.test(String.raw`'a\tbunx shrk'`)).toBe(true);
    expect(BUN_COMMAND.test('run `bun test` first')).toBe(true);
    // Not commands: a path, an identifier, a word that merely contains `bun`.
    expect(BUN_COMMAND.test("import x from './bun/x.ts'")).toBe(false);
    expect(BUN_COMMAND.test('const bunVersion = 1;')).toBe(false);
    expect(BUN_COMMAND.test("describe('bundle')")).toBe(false);
  });

  test('the scan pattern matches a literal outside the ledger and misses a ledger entry that has no string', () => {
    const planted: IFinding = { file: 'packages/x/src/y.ts', lineNo: 1, text: "const c = 'bun test --watch';" };
    expect(BUN_COMMAND.test(planted.text) && !isCommentLine(planted.text)).toBe(true);
    expect(OWN_MAINTENANCE_COMMAND_LEDGER.some((e) => e.file === planted.file && planted.text.includes(e.needle))).toBe(false);
    const ghost = { file: 'packages/inspector/src/self-audit.ts', needle: 'bun run nothing-here' };
    expect(found.some((f) => f.file === ghost.file && f.text.includes(ghost.needle))).toBe(false);
  });
});
