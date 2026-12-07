import { escapeUnsafeTextChars, hasUnsafeTextChar, quotePosixArg } from '@shrkcrft/shared';

/** A `<name>` placeholder at the start of the text. */
const PLACEHOLDER_AT = /^<([a-zA-Z][a-zA-Z0-9_-]*)>/;
/** Characters a POSIX shell gives no meaning to outside quotes (the bare set of `quotePosixArg`). */
const PLAIN_CHAR = /[A-Za-z0-9_@%+=:,./-]/;
/** Characters that end an unquoted word. */
const WORD_END = /[ \t\n\r\v\f;&|()<>]/;
/** Characters that separate simple commands. */
const SEPARATOR = /[\n\r;&|()]/;
/** Inside double quotes these keep a meaning. */
const DOUBLE_QUOTE_ACTIVE = /[$`\\]/;
/** A shell assignment word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Any line break, inside quotes too. */
const LINE_BREAK = /[\n\r\v\f\u2028\u2029]/;

/**
 * The programs a caller value may follow, by basename: SharkCraft itself, and `cd`, which only moves. Every
 * other program is refused, so no list of programs that run their arguments has to be complete. (`echo` is not
 * here: zsh's and dash's `echo` read backslash escapes in a value.)
 */
const VALUE_PROGRAMS = new Set(['shrk', 'sharkcraft', 'cd']);
/** Package runners that may name SharkCraft as the program, with the one word allowed between (`bun run shrk`). */
const LAUNCHERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['npx', new Set<string>()],
  ['bunx', new Set<string>()],
  ['pnpx', new Set<string>()],
  ['bun', new Set(['run', 'x'])],
  ['pnpm', new Set(['exec', 'dlx'])],
  ['yarn', new Set(['run'])],
]);
const LAUNCHED = new Set(['shrk', 'sharkcraft']);
/**
 * SharkCraft's own options whose value it runs as a shell command (`shrk apply … --command <shell>`,
 * `shrk dev … --command`, `shrk packs watch --command`). A value is never their operand. A test cross-checks
 * this set against the flags the CLI reads.
 */
export const SHRK_COMMAND_RUNNING_OPTIONS: ReadonlySet<string> = new Set(['--command']);
/**
 * SharkCraft options and verbs known to load code from the path they are given: `--cwd` (the directory's
 * configuration), `--from` (a migration module), `--contract` (a contract module), `--consumer` (a consumer's
 * configuration), `--pack-paths` (pack manifests), and every argument of `migrate` and `packs`. A caller value is
 * never such a path; a trusted value (the project root, `<repo>`) may be. The list is not complete:
 * `OUTSIDE_PATH` bounds the rest.
 */
const SHRK_CODE_PATH_OPTIONS: ReadonlySet<string> = new Set(['--cwd', '--from', '--contract', '--consumer', '--pack-paths']);
const SHRK_CODE_PATH_VERBS: ReadonlySet<string> = new Set(['migrate', 'packs']);
/**
 * SharkCraft's global options that take a value in the next word (the CLI's `GLOBAL_VALUE_FLAGS`; a test
 * cross-checks the two). Their operand comes before the verb and is not the verb.
 */
export const SHRK_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--cwd', '--compress-type', '--compress-query']);
/**
 * A caller value that names a path outside the workspace: absolute, home-relative or with a `..` segment. Such a
 * value is refused in every argument of `shrk` and `cd`, so a caller can only name things inside the user's own
 * workspace, whatever the option does with it. (This list of code-loading positions is not complete; this rule
 * is what bounds the rest.)
 */
const OUTSIDE_PATH = /^([/~\\]|[A-Za-z]:[/\\])|(^|[/\\])\.\.([/\\]|$)/;

export type CommandSubstitution =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: string };

interface IWordToken {
  readonly kind: 'word';
  readonly raw: string;
  readonly text: string;
  readonly keys: readonly string[];
  /** True when the word's first character came from a value. */
  readonly leadsWithValue: boolean;
  /** The word's text in pieces, each with the key it came from (null for the pack's own text). */
  readonly pieces: readonly { readonly text: string; readonly key: string | null }[];
  /** The word is a descriptor number written against a redirection (`2>`). */
  readonly fd: boolean;
}
type Token = IWordToken | { readonly kind: 'redirect' | 'separator' | 'space' | 'comment'; readonly raw: string };

/**
 * Put caller values (`<task>`, `<repo>`, named inputs) into ONE pack command line so that each value stays
 * one shell word, and an argument of SharkCraft, for the shell that reads the line.
 *
 * A line takes values only when it is a **plain command line**: one line, and outside single quotes nothing
 * but plain characters, blanks, `;`, `&`, `|`, redirections (`<`, `>`, `>>`, `>&`, `<&`, `>|`) and
 * `"…"` parts without `$`, backtick or backslash. Then the words and simple commands read here are the ones
 * a POSIX shell, bash or zsh reads: no escape, expansion, glob, brace, history, subshell, substitution or
 * here-document can move a boundary. From an unquoted `#` (a comment) to the end nothing is substituted.
 *
 * A word that holds a placeholder is written back as its text, with each placeholder replaced by its value,
 * through `quotePosixArg` (`--task "<task>"` becomes `--task 'add login'`). The command is refused (never
 * shown with the value) when:
 * - the line is not plain;
 * - a value holds a character of the unsafe class (`@shrkcrft/shared`: line breaks, controls, bidi, invisible);
 * - a word's first character comes from a value that begins with `-` (the program would read an option);
 * - the value would be the program name or part of an assignment word;
 * - the value would be a redirection target (the caller would choose the file written or read);
 * - the value would be an argument of a program other than `shrk` / `sharkcraft` (by basename, or launched by
 *   `npx` / `bunx` / `pnpx`, `bun run|x`, `pnpm exec|dlx`, `yarn run`) or `cd`, or the value of a SharkCraft
 *   option that runs it (`--command`).
 *
 * A value a pack pipes into, writes to, or `cd`s toward a program that executes it (`echo <x> | sh`,
 * `cd <x> && sh install.sh`) is still the pack author's responsibility (docs/pipelines.md).
 *
 * - a caller value would choose the SharkCraft command (the first positional of `shrk`);
 * - a caller value would be a path SharkCraft loads code from: the operand of `--cwd`, `--from`, `--contract`,
 *   `--consumer` or `--pack-paths`, or an argument of `migrate` or `packs`. This list is not complete;
 * - a caller value in an argument of `shrk` or `cd` names a path outside the workspace (absolute, `~`, a `..`
 *   segment): this bounds every path position the list above does not name.
 * `trustedKeys` names the values SharkCraft itself supplies (the project root), which may stand in all of these.
 *
 * What SharkCraft does with an argument word beyond that is the command's own meaning (a `--save-plan <path>`
 * writes there): a pack keeps caller values out of path positions (docs/pipelines.md).
 *
 * `values` holds only the placeholders to replace; a placeholder not in it is left as written.
 */
export function substituteCommandPlaceholders(
  command: string,
  values: Readonly<Record<string, string>>,
  trustedKeys: ReadonlySet<string> = new Set(),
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
    const refusal = judgeSimpleCommand(s, trustedKeys, values);
    if (refusal === null) continue;
    // A pack placeholder left without a value (`<templateId>`) is `<`, a word, `>` to a shell: name it, since it
    // is what turns the next word into a redirection target.
    const hint =
      refusal.includes('redirection target') && lexed.unfilled.length > 0
        ? ` (the unfilled placeholder ${[...new Set(lexed.unfilled)].map((u) => `<${u}>`).join(', ')} reads as a redirection: give it a value)`
        : '';
    return { ok: false, reason: refusal + hint };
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
function judgeSimpleCommand(
  tokens: readonly Token[],
  trustedKeys: ReadonlySet<string>,
  values: Readonly<Record<string, string>>,
): string | null {
  let operandNext = false;
  let program: IWordToken | null = null;
  // While a launcher (`npx`, `bun run`) has not named SharkCraft yet: the middle words still allowed.
  let launcher: ReadonlySet<string> | null = null;
  // The previous argument was an option whose value SharkCraft runs, or loads code from.
  let runningOptionPending = false;
  let codePathOptionPending = false;
  // A verb that loads code from its arguments (`migrate`, `packs`) came before.
  let codePathVerb = false;
  // SharkCraft's verb (its first positional argument) has been read.
  let verbSeen = false;
  let skipVerbOperand = false;
  for (const t of tokens) {
    if (t.kind === 'redirect') {
      operandNext = true;
      continue;
    }
    if (t.kind !== 'word' || t.fd) continue;
    const names = [...new Set(t.keys)].map((k) => `<${k}>`).join(', ');
    if (operandNext) {
      operandNext = false;
      if (t.keys.length > 0) return `${names} would be a redirection target: the caller would choose the file`;
      continue;
    }
    if (program === null) {
      if (ASSIGNMENT.test(t.raw)) {
        if (t.keys.length > 0) return `${names} is in an assignment word`;
        continue;
      }
      if (t.keys.length > 0) return `${names} stands where the shell reads a command name`;
      program = t;
      launcher = LAUNCHERS.get(basename(t.raw)) ?? null;
      continue;
    }
    if (launcher !== null) {
      if (t.keys.length > 0) return `${names} would name the program "${program.raw}" runs`;
      if (LAUNCHED.has(t.raw)) {
        program = t;
        launcher = null;
        continue;
      }
      // One allowed middle word (`run`, `x`, `exec` …); then SharkCraft must follow.
      launcher = launcher.has(t.raw) ? new Set<string>() : null;
      if (launcher !== null) continue;
    }
    // The first positional argument of shrk chooses the command: a caller value never stands there.
    const isShrk = LAUNCHED.has(basename(program.raw));
    let isVerbPosition = false;
    if (isShrk && !verbSeen) {
      if (skipVerbOperand) skipVerbOperand = false;
      // Judged on the word's text, so an option name assembled from a value (`--compress-t<x>`) is the same option.
      else if (t.text.startsWith('-')) skipVerbOperand = SHRK_GLOBAL_VALUE_OPTIONS.has(t.text);
      else {
        verbSeen = true;
        isVerbPosition = true;
      }
    }
    const wasRunningOption = runningOptionPending;
    const wasCodePathOption = codePathOptionPending;
    runningOptionPending = t.keys.length === 0 && SHRK_COMMAND_RUNNING_OPTIONS.has(t.text);
    codePathOptionPending = t.keys.length === 0 && SHRK_CODE_PATH_OPTIONS.has(t.text);
    if (t.keys.length === 0) {
      if (SHRK_CODE_PATH_VERBS.has(t.text)) codePathVerb = true;
      continue;
    }
    if (!VALUE_PROGRAMS.has(basename(program.raw))) {
      return `${names} would be an argument of "${program.raw}"; a value goes only into a shrk or cd command`;
    }
    // Judged on the word's text, so a quoted `"--command=<x>"` is the same option.
    if (wasRunningOption || SHRK_COMMAND_RUNNING_OPTIONS.has(t.text.split('=')[0]!)) {
      return `${names} would be the value of a SharkCraft option that runs it as a shell command`;
    }
    const untrusted = t.keys.some((k) => !trustedKeys.has(k));
    if (untrusted && isVerbPosition) return `${names} would choose the SharkCraft command`;
    if (untrusted && (wasCodePathOption || codePathVerb || SHRK_CODE_PATH_OPTIONS.has(t.text.split('=')[0]!))) {
      return `${names} would be a path SharkCraft loads code from (--cwd, --from, --contract, --consumer, --pack-paths, migrate, packs)`;
    }
    const outside = t.keys.filter((k) => !trustedKeys.has(k) && OUTSIDE_PATH.test(values[k] ?? ''));
    if (outside.length > 0) {
      return `the value of ${[...new Set(outside)].map((k) => `<${k}>`).join(', ')} is a path outside the workspace (absolute, ~ or ..)`;
    }
    // The assembled word too: two harmless values (or a value beside the pack's `.`) can build `..`. A trusted
    // value stands in as a plain name, so `<repo>/plans/<name>.json` is judged as `R/plans/<name>.json`.
    if (untrusted) {
      // A trusted value stands in as `R` where a path may begin (the word's start, or just after `=`) and as `/R`
      // elsewhere, so a root after `..` still reads as a separate segment (`.<x><repo>` with `.` is `../R`).
      let assembled = '';
      for (const piece of t.pieces) {
        const trusted = piece.key !== null && trustedKeys.has(piece.key);
        assembled += trusted ? (assembled === '' || assembled.endsWith('=') ? 'R' : '/R') : piece.text;
      }
      // Judged whole and after every `=` (`--var out=.<x>/y`, `--key=a=.<x>/y`), since an option's value starts there.
      const candidates = [assembled, ...[...assembled.matchAll(/=/g)].map((m) => assembled.slice(m.index! + 1))];
      if (candidates.some((c) => OUTSIDE_PATH.test(c))) {
        return `${names} would make a path outside the workspace (absolute, ~ or ..)`;
      }
    }
  }
  return null;
}

function basename(path: string): string {
  return path.split('/').pop()!;
}

/** Read the line into shell tokens; values are substituted into the words' text. */
function lex(
  command: string,
  values: Readonly<Record<string, string>>,
): { readonly tokens: Token[]; readonly notPlain: string | null; readonly unfilled: readonly string[] } {
  const known = (at: number): { key: string; length: number } | null => {
    const m = PLACEHOLDER_AT.exec(command.slice(at));
    if (!m || !Object.prototype.hasOwnProperty.call(values, m[1]!)) return null;
    return { key: m[1]!, length: m[0].length };
  };
  const tokens: Token[] = [];
  const unfilled: string[] = [];
  let notPlain: string | null = null;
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
    // (`>>`, `>&`, `>|`, `<&`, `<>`, `&>>`). `<<` is a here-document.
    if (c === '>' || (c === '<' && known(i) === null) || (c === '&' && command[i + 1] === '>')) {
      let j = i + 1;
      if (c === '<') {
        const unknown = PLACEHOLDER_AT.exec(command.slice(i));
        if (unknown) unfilled.push(unknown[1]!);
      }
      if (c === '<' && command[j] === '<') notPlain ??= 'it holds a here-document';
      if (c === '&') notPlain ??= 'it holds "&>", which dash reads as "&" then ">"';
      while (j < n && '<>&|'.includes(command[j]!) && !(command[j] === '<' && known(j) !== null)) j += 1;
      tokens.push({ kind: 'redirect', raw: command.slice(i, j) });
      i = j;
      continue;
    }
    if (SEPARATOR.test(c)) {
      if (c === '(' || c === ')') notPlain ??= 'it holds a subshell or a command substitution';
      tokens.push({ kind: 'separator', raw: c });
      i += 1;
      continue;
    }

    // One word: from here to the next unquoted word end.
    const start = i;
    let text = '';
    const keys: string[] = [];
    let leadsWithValue: boolean | null = null;
    const pieces: { text: string; key: string | null }[] = [];
    const append = (piece: string, key: string | null): void => {
      if (text === '' && piece !== '') leadsWithValue ??= key !== null;
      text += piece;
      if (piece !== '') pieces.push({ text: piece, key });
    };
    const appendQuoted = (inner: string): void => {
      let last = 0;
      for (const m of inner.matchAll(/<([a-zA-Z][a-zA-Z0-9_-]*)>/g)) {
        if (!Object.prototype.hasOwnProperty.call(values, m[1]!)) continue;
        append(inner.slice(last, m.index), null);
        keys.push(m[1]!);
        append(values[m[1]!]!, m[1]!);
        last = m.index! + m[0].length;
      }
      append(inner.slice(last), null);
    };
    while (i < n) {
      const ch = command[i]!;
      if (ch === "'" || ch === '"') {
        const close = command.indexOf(ch, i + 1);
        if (close < 0) {
          notPlain ??= 'it holds an unclosed quote';
          i = n;
          break;
        }
        const inner = command.slice(i + 1, close);
        if (ch === '"' && DOUBLE_QUOTE_ACTIVE.test(inner)) notPlain ??= 'it holds "$", a backtick or a backslash inside "…"';
        appendQuoted(inner);
        i = close + 1;
        continue;
      }
      if (ch === '<') {
        const p = known(i);
        if (p === null) break;
        keys.push(p.key);
        append(values[p.key]!, p.key);
        i += p.length;
        continue;
      }
      if (WORD_END.test(ch)) break;
      // Anything else a shell may escape, expand, glob or substitute: `\`, `$`, backtick, `*`, `?`, `[`, `{`,
      // `~`, `!`, a non-ASCII blank …
      if (!PLAIN_CHAR.test(ch)) notPlain ??= `it holds ${escapeUnsafeTextChars(JSON.stringify(ch))} outside single quotes`;
      append(ch, null);
      i += 1;
    }
    if (i === start) {
      // A character no branch above reads (cannot happen with the sets above): keep it, and refuse the line.
      notPlain ??= 'it holds a character this reader does not know';
      append(command[i]!, null);
      i += 1;
    }
    const raw = command.slice(start, i);
    const fd = keys.length === 0 && /^[0-9]+$/.test(raw) && (command[i] === '<' || command[i] === '>');
    tokens.push({ kind: 'word', raw, text, keys, leadsWithValue: leadsWithValue ?? false, fd, pieces });
  }
  return { tokens, notPlain, unfilled };
}
