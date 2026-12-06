import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { OWN_MAINTENANCE_COMMAND_LEDGER } from './own-maintenance-command-ledger.ts';

const ROOT = resolve(import.meta.dir, '../../../..');
const PACKAGES = join(ROOT, 'packages');

/** A literal `bun …` command: `bun x|run|test|install|build|add|pm|--…`, or `bunx`. */
const BUN_COMMAND = /\bbun (?:x |run |test|install|build|add|pm|--)|\bbunx\b/;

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

  test('the scan pattern matches a literal outside the ledger and misses a ledger entry that has no string', () => {
    const planted: IFinding = { file: 'packages/x/src/y.ts', lineNo: 1, text: "const c = 'bun test --watch';" };
    expect(BUN_COMMAND.test(planted.text) && !isCommentLine(planted.text)).toBe(true);
    expect(OWN_MAINTENANCE_COMMAND_LEDGER.some((e) => e.file === planted.file && planted.text.includes(e.needle))).toBe(false);
    const ghost = { file: 'packages/inspector/src/self-audit.ts', needle: 'bun run nothing-here' };
    expect(found.some((f) => f.file === ghost.file && f.text.includes(ghost.needle))).toBe(false);
  });
});
