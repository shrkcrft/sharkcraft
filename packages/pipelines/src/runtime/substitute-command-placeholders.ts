import { hasUnsafeTextChar, quotePosixArg } from '@shrkcrft/shared';

/** A `<name>` placeholder at the start of the text. */
const PLACEHOLDER_AT = /^<([a-zA-Z][a-zA-Z0-9_-]*)>/;
/** Characters a POSIX shell gives no meaning to outside quotes (the bare set of `quotePosixArg`). */
const PLAIN_CHAR = /[A-Za-z0-9_@%+=:,./-]/;
/** Characters that end an unquoted word. */
const WORD_END = /[\s;&|()<>]/;
/** Characters after which the next word is a command name. */
const COMMAND_SEPARATOR = /[\n;&|(]/;
/** Inside double quotes these keep a meaning, so the word's text cannot be known. */
const DOUBLE_QUOTE_ACTIVE = /[$`\\]/;
/** A shell assignment word: in command position the next word is still the command name. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A file-descriptor number written against a redirection (`2>out`). */
const FD_NUMBER = /^[0-9]+$/;
/**
 * Reserved words, built-ins and common wrappers after which the shell (or the wrapper) reads another command,
 * or which read their arguments as code. A command that holds one of them in command position is not a plain
 * command line: no caller value is put into it.
 */
const COMPOUND_WORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', 'case', 'esac', 'select',
  'function', 'coproc', 'time', '!', '{', '}', '[[', ']]', 'eval', 'let', 'exec', 'trap', 'source', '.',
  'command', 'builtin', 'env', 'xargs', 'sudo', 'doas', 'nohup', 'nice', 'timeout', 'stdbuf',
]);

export type CommandSubstitution =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Put caller values (`<task>`, `<repo>`, named inputs) into ONE pack command line so that each value stays
 * one shell word for the shell that reads the line.
 *
 * A word that holds a placeholder is read as a POSIX shell word: unquoted plain characters, `'…'` and `"…"`
 * parts. Its text, with each placeholder replaced by its value, is written back through `quotePosixArg`
 * (so `--task "<task>"` becomes `--task 'add login'` and `<repo>/plans/<name>.json` one quoted word).
 * Everything else in the command is copied as written; from an unquoted `#` (a comment) to the end of the
 * command nothing is substituted.
 *
 * The command is refused (never shown with the value) when:
 * - a value holds a character of the unsafe class (`@shrkcrft/shared`: line breaks, controls, bidi, invisible);
 * - a word begins with a value that begins with `-` (the program would read it as an option);
 * - the word holds anything whose meaning a shell decides (`$`, `~`, globs, a backslash, an unclosed quote,
 *   `$`/backtick/backslash inside `"…"`), so its text is not known;
 * - the placeholder stands where a shell reads a command name (after a separator, an assignment word or a
 *   redirection): the caller would choose the program;
 * - the command is not a plain command line: it spans lines, holds a here-document (`<<`), `((`, or a
 *   reserved word, a code-reading built-in or a command wrapper in command position (`if`, `{`, `eval`, `[[`,
 *   `env`, `xargs`, `sudo` …).
 *
 * A program that parses an argument again as code or as a command (`sh -c`, `ssh`, `npx`, …) sees the value
 * as such: that is the pack author's choice and is not detected (docs/pipelines.md).
 *
 * `values` holds only the placeholders to replace; a placeholder not in it is left as written.
 */
export function substituteCommandPlaceholders(
  command: string,
  values: Readonly<Record<string, string>>,
): CommandSubstitution {
  const known = (at: number): { key: string; length: number } | null => {
    const m = PLACEHOLDER_AT.exec(command.slice(at));
    if (!m || !Object.prototype.hasOwnProperty.call(values, m[1]!)) return null;
    return { key: m[1]!, length: m[0].length };
  };

  let out = '';
  let i = 0;
  let commandPosition = true;
  // The next word is a redirection's operand: it does not end command position.
  let operandPending = false;
  // Why this is not a plain command line, if it is not.
  // A line break anywhere (inside quotes too) makes the command more than one line of a script.
  let notPlain: string | null = /[\n\r\v\f\u2028\u2029]/.test(command) ? 'it spans more than one line' : null;
  let substituted = false;
  const n = command.length;
  while (i < n) {
    const c = command[i]!;
    if (/\s/.test(c)) {
      if (c === '\n' || c === '\r') commandPosition = true;
      out += c;
      i += 1;
      continue;
    }
    if (c === '#') {
      out += command.slice(i);
      break;
    }
    if (c === '<' && known(i) === null) {
      if (command[i + 1] === '<') notPlain ??= 'it holds a here-document';
      operandPending = true;
      out += c;
      i += 1;
      continue;
    }
    if (c === '>') {
      operandPending = true;
      out += c;
      i += 1;
      continue;
    }
    if (COMMAND_SEPARATOR.test(c) || c === ')') {
      if (c === '(' && command[i + 1] === '(') notPlain ??= 'it holds an arithmetic command';
      // After `)` a case branch reads a command: keeping command position is the safe reading.
      commandPosition = true;
      operandPending = false;
      out += c;
      i += 1;
      continue;
    }

    // One word: from here to the next unquoted word end.
    const start = i;
    let text = '';
    const keys: string[] = [];
    let knowable = true;
    let leadingValue: string | null = null;
    while (i < n) {
      const ch = command[i]!;
      if (ch === "'") {
        const close = command.indexOf("'", i + 1);
        if (close < 0) {
          knowable = false;
          i = n;
          break;
        }
        text += replaceInQuoted(command.slice(i + 1, close), values, keys, text === '' ? (v) => (leadingValue ??= v) : null);
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        const close = command.indexOf('"', i + 1);
        if (close < 0) {
          knowable = false;
          i = n;
          break;
        }
        const inner = command.slice(i + 1, close);
        if (DOUBLE_QUOTE_ACTIVE.test(inner)) knowable = false;
        text += replaceInQuoted(inner, values, keys, text === '' ? (v) => (leadingValue ??= v) : null);
        i = close + 1;
        continue;
      }
      if (ch === '<') {
        const p = known(i);
        if (p === null) break;
        keys.push(p.key);
        if (text === '') leadingValue ??= values[p.key]!;
        text += values[p.key]!;
        i += p.length;
        continue;
      }
      if (WORD_END.test(ch)) break;
      if (!PLAIN_CHAR.test(ch)) knowable = false;
      text += ch;
      i += 1;
    }
    const word = command.slice(start, i);
    const wasCommandPosition = commandPosition;
    const wasOperand = operandPending;
    operandPending = false;
    if (keys.length === 0) {
      out += word;
      if (wasOperand) continue;
      if (wasCommandPosition) {
        if (COMPOUND_WORDS.has(word)) notPlain ??= `it holds "${word}" in command position`;
        // An assignment or a descriptor number before a redirection keeps the command name ahead.
        if (ASSIGNMENT.test(word) || (FD_NUMBER.test(word) && (command[i] === '>' || command[i] === '<'))) continue;
      }
      commandPosition = false;
      continue;
    }
    substituted = true;
    const names = [...new Set(keys)].map((k) => `<${k}>`).join(', ');
    if (wasCommandPosition && !wasOperand) {
      return { ok: false, reason: `${names} stands where the shell reads a command name` };
    }
    if (!wasOperand) commandPosition = false;
    const unsafe = [...new Set(keys)].filter((k) => hasUnsafeTextChar(values[k]!));
    if (unsafe.length > 0) {
      return {
        ok: false,
        reason: `the value of ${unsafe.map((k) => `<${k}>`).join(', ')} holds a line break or another control or invisible character`,
      };
    }
    if (!knowable) return { ok: false, reason: `${names} is in a word whose text depends on the shell` };
    if (leadingValue !== null && leadingValue.startsWith('-')) {
      return { ok: false, reason: `the value of ${names} begins with "-", so the program would read it as an option` };
    }
    out += quotePosixArg(text);
  }
  if (substituted && notPlain !== null) {
    return { ok: false, reason: `the command is not a plain command line (${notPlain}), so no value is put into it` };
  }
  return { ok: true, command: out };
}

/**
 * Replace the known placeholders inside one quoted part, recording which ones were used. `onLeading` receives
 * the value of a placeholder that opens the part, when the part opens the word.
 */
function replaceInQuoted(
  inner: string,
  values: Readonly<Record<string, string>>,
  keys: string[],
  onLeading: ((value: string) => void) | null,
): string {
  return inner.replace(/<([a-zA-Z][a-zA-Z0-9_-]*)>/g, (whole, key: string, offset: number) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return whole;
    keys.push(key);
    if (offset === 0 && onLeading !== null) onLeading(values[key]!);
    return values[key]!;
  });
}
