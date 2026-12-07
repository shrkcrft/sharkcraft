import { quotePosixArg } from '@shrkcrft/shared';

/** A `<name>` placeholder at the start of the text. */
const PLACEHOLDER_AT = /^<([a-zA-Z][a-zA-Z0-9_-]*)>/;
/** Characters a POSIX shell gives no meaning to outside quotes (the bare set of `quotePosixArg`). */
const PLAIN_CHAR = /[A-Za-z0-9_@%+=:,./-]/;
/** Characters that end an unquoted word. */
const WORD_END = /[\s;&|()<>]/;
/** Characters after which the next word is a command name. */
const COMMAND_SEPARATOR = /[\n;&|(]/;
/** C0, DEL, C1, U+2028/U+2029 and the bidi controls: a value holding one never enters a command line. */
const UNSAFE_VALUE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Inside double quotes these keep a meaning, so the word's text cannot be known. */
const DOUBLE_QUOTE_ACTIVE = /[$`\\]/;

export type CommandSubstitution =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Put caller values (`<task>`, `<repo>`, named inputs) into ONE pack command line so that each value stays
 * one shell word and cannot become shell syntax.
 *
 * A word that holds a placeholder is read as a POSIX shell word: unquoted plain characters, `'…'` and `"…"`
 * parts. Its text, with each placeholder replaced by its value, is written back through `quotePosixArg`
 * (so `--task "<task>"` becomes `--task 'add login'` and `<repo>/plans/<name>.json` one quoted word).
 * Everything else in the command is copied as written; a placeholder after an unquoted `#` (a comment)
 * is left alone.
 *
 * The command is refused (never shown with the value) when:
 * - a value holds a line break or another control character;
 * - the word holds anything whose meaning a shell decides (`$`, `~`, globs, a backslash, an unclosed quote,
 *   `$`/backtick/backslash inside `"…"`), so its text is not known;
 * - the placeholder stands where a shell reads a command name (the caller would choose the program).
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
  const n = command.length;
  while (i < n) {
    const c = command[i]!;
    if (/\s/.test(c)) {
      if (c === '\n') commandPosition = true;
      out += c;
      i += 1;
      continue;
    }
    if (c === '#') {
      out += command.slice(i);
      break;
    }
    if (COMMAND_SEPARATOR.test(c) || c === ')' || c === '>' || (c === '<' && known(i) === null)) {
      if (COMMAND_SEPARATOR.test(c)) commandPosition = true;
      out += c;
      i += 1;
      continue;
    }

    // One word: from here to the next unquoted word end.
    const start = i;
    let text = '';
    const keys: string[] = [];
    let knowable = true;
    while (i < n) {
      const ch = command[i]!;
      if (ch === "'") {
        const close = command.indexOf("'", i + 1);
        if (close < 0) {
          knowable = false;
          i = n;
          break;
        }
        text += replaceInQuoted(command.slice(i + 1, close), values, keys);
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
        text += replaceInQuoted(inner, values, keys);
        i = close + 1;
        continue;
      }
      if (ch === '<') {
        const p = known(i);
        if (p === null) break;
        keys.push(p.key);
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
    commandPosition = false;
    if (keys.length === 0) {
      out += word;
      continue;
    }
    const names = [...new Set(keys)].map((k) => `<${k}>`).join(', ');
    if (wasCommandPosition) return { ok: false, reason: `${names} stands where the shell reads a command name` };
    const unsafe = [...new Set(keys)].filter((k) => UNSAFE_VALUE.test(values[k]!));
    if (unsafe.length > 0) {
      return {
        ok: false,
        reason: `the value of ${unsafe.map((k) => `<${k}>`).join(', ')} holds a line break or another control character`,
      };
    }
    if (!knowable) return { ok: false, reason: `${names} is in a word whose text depends on the shell` };
    out += quotePosixArg(text);
  }
  return { ok: true, command: out };
}

/** Replace the known placeholders inside one quoted part, recording which ones were used. */
function replaceInQuoted(inner: string, values: Readonly<Record<string, string>>, keys: string[]): string {
  return inner.replace(/<([a-zA-Z][a-zA-Z0-9_-]*)>/g, (whole, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return whole;
    keys.push(key);
    return values[key]!;
  });
}
