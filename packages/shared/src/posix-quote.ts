import { hasUnsafeTextChar } from './unsafe-text.ts';
/**
 * POSIX shell quoting. One authority for turning an argument vector into text
 * a `/bin/sh` parses back into exactly that vector.
 *
 * Only characters that no POSIX shell treats specially stay bare; everything
 * else (spaces, quotes, `$`, `;`, backslashes, globs, newlines, the empty
 * string) is wrapped in single quotes, with an embedded `'` written `'\''`.
 * Single quotes keep a newline literal, so a newline survives a round trip.
 *
 * The first word of a command is quoted when it contains `=`, because a bare
 * `A=b` there is a variable assignment, not a program.
 *
 * A word that starts with `=` is quoted too (zsh's `=cmd` expansion).
 *
 * This is POSIX only: it is not valid for `cmd.exe` or PowerShell.
 */
const SAFE_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/** A leading `=` is quoted: zsh expands a word `=cmd` to the path of `cmd`. */
const LEADING_EQUALS = /^=/;

/** Quote ONE argument for a POSIX shell. */
export function quotePosixArg(arg: string): string {
  if (arg.length > 0 && SAFE_BARE.test(arg) && !LEADING_EQUALS.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Render an argument vector as one POSIX shell command line. */
export function renderPosixCommand(argv: readonly string[]): string {
  return argv
    .map((arg, i) => (i === 0 && arg.includes('=') ? `'${arg.replaceAll("'", "'\\''")}'` : quotePosixArg(arg)))
    .join(' ');
}

/**
 * Quote caller-supplied (or repo-derived) text, a task, query, intent, path or
 * id, as ONE word of a printed command. Returns `null` when the text cannot be
 * printed safely:
 * - it holds a character of the unsafe class (a line break forges a line, a
 *   control or bidi character hides text);
 * - it starts with `-` (the program would read an option);
 * - it is empty (`''` would print as an empty argument, not as "fill this in");
 * - it holds a backtick (hints are often shown in a markdown code span, and a
 *   backtick closes it and truncates any extractor that reads the span).
 * The caller then prints a `"<task>"`-style placeholder, or leaves the command
 * out when it writes (`--apply`, `--write`).
 */
export function callerShellWord(value: string): string | null {
  if (value.length === 0 || hasUnsafeTextChar(value) || value.startsWith('-') || value.includes('`')) return null;
  return quotePosixArg(value);
}
