import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * The production scan behind the literal-`bun`-command ledger (V3.7).
 *
 * It parses every `.ts` / `.tsx` file under `packages/*\/src` (tests and
 * `node_modules` / `dist` excluded) with the TypeScript parser and looks at the
 * DECODED text of every string and template literal, so comments and escapes
 * stop mattering (`'a\nbun test'` is read as two lines). A finding is:
 *
 *  - a string, template or regular-expression text with the word `bun` followed by a space, a tab, a
 *    backtick or `x` (`bunx`), not part of a path or identifier
 *    (`./bun`, `my-bun `); or
 *  - an array literal whose FIRST element is the string `bun` or `bunx` and that
 *    has at least one more string element (a spawn argv: `['bun', 'test']`).
 */
export interface IBunFinding {
  /** Path relative to the repository root, `/`-separated. */
  readonly file: string;
  readonly line: number;
  /** The source line(s) the literal or array sits on: ledger needles match these. */
  readonly sourceText: string;
  /** The decoded text (a string) or the rendered elements (an array). */
  readonly decoded: string;
}

/** The word `bun` as a command: followed by a space, tab or backtick, or `bunx`; not after a path or identifier character. */
export const BUN_TEXT = /(?<![A-Za-z0-9_\-./])bun(?:x\b|[ \t`])/;

const MANAGER_HEADS: ReadonlySet<string> = new Set(['bun', 'bunx']);

function sourceFiles(packagesDir: string): string[] {
  const out: string[] = [];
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
      else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
    }
  };
  for (const pkg of readdirSync(packagesDir)) walk(join(packagesDir, pkg, 'src'));
  return out.sort();
}

/** Scan one source text; `file` is only a label. */
export function scanSourceForBunCommands(file: string, text: string): IBunFinding[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = text.split('\n');
  const out: IBunFinding[] = [];
  const add = (node: ts.Node, decoded: string): void => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
    out.push({ file, line: start + 1, sourceText: lines.slice(start, end + 1).join('\n'), decoded });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (BUN_TEXT.test(node.text)) add(node, node.text);
    } else if (ts.isRegularExpressionLiteral(node)) {
      if (BUN_TEXT.test(node.text)) add(node, node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (BUN_TEXT.test(node.text)) add(node, node.text);
    } else if (ts.isArrayLiteralExpression(node)) {
      const [head, ...rest] = node.elements;
      if (
        head !== undefined &&
        ts.isStringLiteralLike(head) &&
        MANAGER_HEADS.has(head.text) &&
        rest.some((e) => ts.isStringLiteralLike(e))
      ) {
        add(node, node.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : '…')).join(' '));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Scan every shipped source file under `<root>/packages/*\/src`. */
export function scanRepositoryForBunCommands(root: string): IBunFinding[] {
  const out: IBunFinding[] = [];
  for (const abs of sourceFiles(join(root, 'packages'))) {
    const file = relative(root, abs).split('\\').join('/');
    out.push(...scanSourceForBunCommands(file, readFileSync(abs, 'utf8')));
  }
  return out;
}
