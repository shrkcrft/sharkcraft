import { hasUnsafeTextChar, quotePosixArg } from '@shrkcrft/shared';

/** A `<name>` placeholder at the start of the text. */
const PLACEHOLDER_AT = /^<([a-zA-Z][a-zA-Z0-9_-]*)>/;
/** Characters a POSIX shell gives no meaning to outside quotes (the bare set of `quotePosixArg`). */
const PLAIN_CHAR = /[A-Za-z0-9_@%+=:,./-]/;
/** A program name that is one bare word: no quotes, escapes, expansions or `=`. */
const BARE_NAME = /^[A-Za-z0-9_@%+:,./-]+$/;
/** Characters that end an unquoted word (only ASCII blanks separate words in a POSIX shell). */
const WORD_END = /[ \t\n\r\v\f;&|()<>]/;
/** Characters that separate simple commands. */
const SEPARATOR = /[\n\r;&|()]/;
/** Inside double quotes these keep a meaning, so the word's text cannot be known. */
const DOUBLE_QUOTE_ACTIVE = /[$`\\]/;
/** A shell assignment word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Any line break, inside quotes too. */
const LINE_BREAK = /[\n\r\v\f\u2028\u2029]/;

/** Shell reserved words: a command that holds one in command position is a compound command. */
const KEYWORDS = new Set([
  '!', '[[', ']]', '{', '}', 'case', 'coproc', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'function', 'if',
  'in', 'select', 'then', 'time', 'until', 'while',
]);
/**
 * Program names whose arguments may be run as a command or read as code: every shell built-in except the few
 * that only print or move (`echo`, `cd`, `pwd`, `true`, `false`, `:`), the shells themselves, and the common
 * command wrappers. A value is never put into the arguments of one of them.
 */
const CODE_RUNNERS = new Set([
  '.', '[', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'command', 'compgen', 'complete', 'compopt',
  'continue', 'declare', 'dirs', 'disown', 'enable', 'eval', 'exec', 'exit', 'export', 'fc', 'fg', 'getopts',
  'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf', 'pushd',
  'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'times',
  'trap', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh',
  'env', 'xargs', 'sudo', 'doas', 'su', 'runuser', 'pkexec', 'nohup', 'nice', 'ionice', 'timeout', 'stdbuf',
  'setsid', 'flock', 'strace', 'ltrace', 'script', 'parallel', 'busybox', 'watch', 'chroot', 'unshare',
  'nsenter', 'caffeinate', 'taskset', 'numactl', 'chrt', 'unbuffer', 'entr', 'systemd-run', 'fakeroot', 'xvfb-run',
  'ash', 'rbash', 'yash', 'posh', 'osh', 'nu', 'pwsh', 'xonsh',
  // zsh built-ins and precommand modifiers (commands are pasted into zsh, the macOS default shell).
  'print', 'noglob', 'nocorrect', 'integer', 'float', 'emulate', 'vared', 'autoload', 'zmodload', 'sched',
  'functions', 'setopt', 'unsetopt', 'disable', 'repeat', '-',
]);

export type CommandSubstitution =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: string };

interface IWordToken {
  readonly kind: 'word';
  readonly raw: string;
  readonly text: string;
  readonly keys: readonly string[];
  readonly knowable: boolean;
  /** True when the word's first character came from a value. */
  readonly leadsWithValue: boolean;
  /** The word is a descriptor number written against a redirection (`2>`). */
  readonly fd: boolean;
}
type Token = IWordToken | { readonly kind: 'redirect' | 'separator' | 'space' | 'comment'; readonly raw: string };

/**
 * Put caller values (`<task>`, `<repo>`, named inputs) into ONE pack command line so that each value stays
 * one shell word, and an argument, for the shell that reads the line.
 *
 * The line is read as POSIX shell tokens. A word that holds a placeholder is written back as its text, with
 * each placeholder replaced by its value, through `quotePosixArg` (so `--task "<task>"` becomes
 * `--task 'add login'` and `<repo>/plans/<name>.json` one quoted word). Everything else is copied as written;
 * from an unquoted `#` (a comment) to the end of the line nothing is substituted.
 *
 * A value goes only into an argument (or a redirection target) of a simple command whose program name is one
 * bare word that is not a shell keyword, a code-reading built-in, a shell or a command wrapper (compared by
 * its basename). The command is refused (never shown with the value) when:
 * - a value holds a character of the unsafe class (`@shrkcrft/shared`: line breaks, controls, bidi, invisible);
 * - a word's first character comes from a value that begins with `-` (the program would read an option);
 * - the word holds anything whose meaning a shell decides (`$`, `~`, globs, a backslash, an unclosed quote,
 *   `$`/backtick/backslash inside `"…"`), so its text is not known;
 * - the value would be the program name, part of an assignment word, or an argument of a program that is not a
 *   plain name or that runs its arguments (`env`, `xargs`, `sudo`, `eval`, `bash`, `printf`, `[` …);
 * - the line is not a plain command line: it spans lines, or holds a here-document (`<<`), `((`, or a reserved
 *   word in command position (`if`, `{`, `!`, `time`, `[[` …).
 *
 * A program outside that list that runs its argument (`find -exec`, `ssh`, `npx <x>`, `node -e`) is the pack
 * author's responsibility (docs/pipelines.md). `values` holds only the placeholders to replace; a placeholder
 * not in it is left as written.
 */
export function substituteCommandPlaceholders(
  command: string,
  values: Readonly<Record<string, string>>,
): CommandSubstitution {
  const lexed = lex(command, values);
  const words = lexed.tokens.filter((t): t is IWordToken => t.kind === 'word');
  if (!words.some((w) => w.keys.length > 0)) return { ok: true, command };

  const notPlain = LINE_BREAK.test(command) ? 'it spans more than one line' : lexed.notPlain;
  if (notPlain !== null) {
    return { ok: false, reason: `the command is not a plain command line (${notPlain}), so no value is put into it` };
  }

  // Judge every simple command (the tokens between separators).
  const simples: Token[][] = [[]];
  for (const t of lexed.tokens) {
    if (t.kind === 'separator') simples.push([]);
    else simples[simples.length - 1]!.push(t);
  }
  for (const s of simples) {
    const refusal = judgeSimpleCommand(s);
    if (refusal !== null) return { ok: false, reason: refusal };
  }

  for (const w of words) {
    if (w.keys.length === 0) continue;
    const names = [...new Set(w.keys)].map((k) => `<${k}>`).join(', ');
    const unsafe = [...new Set(w.keys)].filter((k) => hasUnsafeTextChar(values[k]!));
    if (unsafe.length > 0) {
      return {
        ok: false,
        reason: `the value of ${unsafe.map((k) => `<${k}>`).join(', ')} holds a line break or another control or invisible character`,
      };
    }
    if (!w.knowable) return { ok: false, reason: `${names} is in a word whose text depends on the shell` };
    if (w.leadsWithValue && w.text.startsWith('-')) {
      return { ok: false, reason: `the value of ${names} begins with "-", so the program would read it as an option` };
    }
  }
  return {
    ok: true,
    command: lexed.tokens.map((t) => (t.kind === 'word' && t.keys.length > 0 ? quotePosixArg(t.text) : t.raw)).join(''),
  };
}

/** The refusal for one simple command, or null. */
function judgeSimpleCommand(tokens: readonly Token[]): string | null {
  let operandNext = false;
  let program: IWordToken | null = null;
  for (const t of tokens) {
    if (t.kind === 'redirect') {
      operandNext = true;
      continue;
    }
    if (t.kind !== 'word' || t.fd) continue;
    if (operandNext) {
      operandNext = false;
      continue;
    }
    const names = [...new Set(t.keys)].map((k) => `<${k}>`).join(', ');
    if (program === null) {
      if (ASSIGNMENT.test(t.raw)) {
        if (t.keys.length > 0) return `${names} is in an assignment word`;
        continue;
      }
      if (t.keys.length > 0) return `${names} stands where the shell reads a command name`;
      program = t;
      continue;
    }
    if (t.keys.length === 0) continue;
    if (!BARE_NAME.test(program.raw)) return `${names} is an argument of "${program.raw}", which is not a plain program name`;
    const base = program.raw.split('/').pop()!;
    // A versioned name (`bash-5.2`, `zsh5`) is the same program.
    const unversioned = base.replace(/[-.]?[0-9][0-9.]*$/, '');
    if (CODE_RUNNERS.has(base) || KEYWORDS.has(base) || CODE_RUNNERS.has(unversioned)) {
      return `${names} is an argument of "${base}", which may run its arguments as a command or as code`;
    }
  }
  return null;
}

/** Read the line into shell tokens; values are substituted into the words' text. */
function lex(
  command: string,
  values: Readonly<Record<string, string>>,
): { readonly tokens: Token[]; readonly notPlain: string | null } {
  const known = (at: number): { key: string; length: number } | null => {
    const m = PLACEHOLDER_AT.exec(command.slice(at));
    if (!m || !Object.prototype.hasOwnProperty.call(values, m[1]!)) return null;
    return { key: m[1]!, length: m[0].length };
  };
  const tokens: Token[] = [];
  let notPlain: string | null = null;
  let commandPosition = true;
  // The next word is a redirection's target: never a command name or a reserved word.
  let operandNext = false;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const c = command[i]!;
    if (c === ' ' || c === '\t' || c === '\v' || c === '\f') {
      tokens.push({ kind: 'space', raw: c });
      i += 1;
      continue;
    }
    if (c === '#') {
      tokens.push({ kind: 'comment', raw: command.slice(i) });
      break;
    }
    // A redirection operator: `<` (not a placeholder), `>`, or `&>`, with the operator characters after it
    // (`>>`, `>&`, `>|`, `<&`, `<>`, `<<`, `&>>`).
    if (c === '>' || (c === '<' && known(i) === null) || (c === '&' && command[i + 1] === '>')) {
      let j = i + 1;
      if (c === '<' && command[j] === '<') notPlain ??= 'it holds a here-document';
      while (j < n && '<>&|'.includes(command[j]!) && !(command[j] === '<' && known(j) !== null)) j += 1;
      tokens.push({ kind: 'redirect', raw: command.slice(i, j) });
      operandNext = true;
      i = j;
      continue;
    }
    if (SEPARATOR.test(c)) {
      if (c === '(' && command[i + 1] === '(') notPlain ??= 'it holds an arithmetic command';
      // `$(…)`, `<(…)`, `>(…)` and a subshell nest a command inside this one: the simple commands this lexer
      // reads would not be the ones a shell runs.
      if (c === '(' || c === ')') notPlain ??= 'it holds a subshell or a command substitution';
      tokens.push({ kind: 'separator', raw: c });
      commandPosition = true;
      operandNext = false;
      i += 1;
      continue;
    }

    // One word: from here to the next unquoted word end.
    const start = i;
    let text = '';
    const keys: string[] = [];
    let knowable = true;
    let leadsWithValue: boolean | null = null;
    const append = (piece: string, fromValue: boolean): void => {
      if (text === '' && piece !== '') leadsWithValue ??= fromValue;
      text += piece;
    };
    const appendQuoted = (inner: string): void => {
      let last = 0;
      for (const m of inner.matchAll(/<([a-zA-Z][a-zA-Z0-9_-]*)>/g)) {
        if (!Object.prototype.hasOwnProperty.call(values, m[1]!)) continue;
        append(inner.slice(last, m.index), false);
        keys.push(m[1]!);
        append(values[m[1]!]!, true);
        last = m.index! + m[0].length;
      }
      append(inner.slice(last), false);
    };
    while (i < n) {
      const ch = command[i]!;
      if (ch === "'" || ch === '"') {
        const close = command.indexOf(ch, i + 1);
        if (close < 0) {
          knowable = false;
          i = n;
          break;
        }
        const inner = command.slice(i + 1, close);
        if (ch === '"' && DOUBLE_QUOTE_ACTIVE.test(inner)) knowable = false;
        appendQuoted(inner);
        i = close + 1;
        continue;
      }
      if (ch === '<') {
        const p = known(i);
        if (p === null) break;
        keys.push(p.key);
        append(values[p.key]!, true);
        i += p.length;
        continue;
      }
      if (WORD_END.test(ch)) break;
      if (ch === '`') notPlain ??= 'it holds a command substitution';
      if (!PLAIN_CHAR.test(ch)) knowable = false;
      append(ch, false);
      i += 1;
    }
    if (i === start) {
      // A character no branch above reads (cannot happen with the sets above): keep it, unknown, and go on.
      knowable = false;
      append(command[i]!, false);
      i += 1;
    }
    const raw = command.slice(start, i);
    const fd = keys.length === 0 && /^[0-9]+$/.test(raw) && (command[i] === '<' || command[i] === '>');
    const operand = operandNext && !fd;
    if (operand) operandNext = false;
    if (commandPosition && !operand && keys.length === 0 && !fd && KEYWORDS.has(raw)) {
      notPlain ??= `it holds "${raw}" in command position`;
    }
    if (!fd && !operand && !ASSIGNMENT.test(raw)) commandPosition = false;
    tokens.push({ kind: 'word', raw, text, keys, knowable, leadsWithValue: leadsWithValue ?? false, fd });
  }
  return { tokens, notPlain };
}
