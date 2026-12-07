import { escapeUnsafeTextChars, hasUnsafeTextChar } from './unsafe-text.ts';

/**
 * `text` as written when it is one plain line, JSON-quoted when it holds a
 * line break or another character of the unsafe class (`unsafe-text.ts`), so a
 * reason line that names pack or caller text stays on one line and shows those
 * characters as escapes. (JSON leaves DEL, C1, U+2028/2029, the bidi and the
 * invisible characters as they are; they are written as \u escapes here.)
 */
export function quoteIfUnprintable(text: string): string {
  if (!hasUnsafeTextChar(text)) return text;
  return escapeUnsafeTextChars(JSON.stringify(text));
}
