import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { BUN_TEXT, scanRepositoryForBunCommands, scanSourceForBunCommands } from './literal-bun-scan.ts';
import { OWN_MAINTENANCE_COMMAND_LEDGER } from './own-maintenance-command-ledger.ts';

const ROOT = resolve(import.meta.dir, '../../../..');

describe('literal bun command ledger (V3.7)', () => {
  const found = scanRepositoryForBunCommands(ROOT);

  test('every literal `bun …` command string or spawn array is in the ledger', () => {
    const unledgered = found.filter(
      (f) => !OWN_MAINTENANCE_COMMAND_LEDGER.some((e) => e.file === f.file && f.sourceText.includes(e.needle)),
    );
    expect(unledgered.map((f) => `${f.file}:${f.line}: ${f.decoded.replace(/\n/g, ' ⏎ ')}`)).toEqual([]);
  });

  test('every ledger entry still matches a string in its file', () => {
    const stale = OWN_MAINTENANCE_COMMAND_LEDGER.filter(
      (e) => !found.some((f) => f.file === e.file && f.sourceText.includes(e.needle)),
    );
    expect(stale.map((e) => `${e.file}: ${e.needle}`)).toEqual([]);
  });

  test('every entry carries its reason', () => {
    for (const e of OWN_MAINTENANCE_COMMAND_LEDGER) expect(e.why.length).toBeGreaterThan(10);
  });
});

describe('the production scan (B3, N7)', () => {
  const scan = (src: string, file = 'x.ts') => scanSourceForBunCommands(file, src).map((f) => f.decoded);

  test('a literal after an escaped newline inside a string is caught', () => {
    expect(scan(String.raw`const s = 'shrk check boundaries\nbun test\n';`)).toHaveLength(1);
    expect(scan(String.raw`const s = 'a\tbunx shrk';`)).toHaveLength(1);
  });

  test('template literal text is scanned, including a line that starts with " * "', () => {
    expect(scan('const t = `x\n * bun run build\n`;')).toHaveLength(1);
    expect(scan('const t = `before ${v} bun test after`;')).toHaveLength(1);
  });

  test('a command after a colon, in backticks, or in JSX text is caught', () => {
    expect(scan("const a = 'x:bun test';")).toHaveLength(1);
    expect(scan('const a = "run `bun install`";')).toHaveLength(1);
    expect(scan("const el = <code>{'SHRK=1 bun run mcp'}</code>;", 'y.tsx')).toHaveLength(1);
  });

  test('a spawn argv whose head is bun is caught, however its tail is built', () => {
    expect(scan("const a = ['bun', 'test', file];")).toHaveLength(1);
    expect(scan("const a = ['bun', 'run', script, ...rest];")).toHaveLength(1);
    expect(scan("const a = ['bunx', 'shrk'];").length).toBeGreaterThan(0);
    // Not an argv: a name list, or a head that is not bun.
    expect(scan("const a = ['bun'];")).toHaveLength(0);
    expect(scan("const a = ['npm', 'run', 'x'];")).toHaveLength(0);
    expect(scan("const a = [x, 'bun'];")).toHaveLength(0);
  });

  test('comments, paths, identifiers and words that merely contain bun are not commands', () => {
    expect(scan('// run bun test here\nconst a = 1; /* bun run x */')).toHaveLength(0);
    expect(scan("import x from './bun/x.ts'; import { test } from 'bun:test';")).toHaveLength(0);
    expect(scan('const bunVersion = 1; const bundle = "bundle build";')).toHaveLength(0);
    expect(BUN_TEXT.test('my-bun x')).toBe(false);
  });
});
