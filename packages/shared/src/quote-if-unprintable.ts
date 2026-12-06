/**
 * `text` as written when it is one plain line, JSON-quoted when it holds a
 * control character or a line break, so a reason line that names pack text
 * stays on one line and shows the control characters as escapes. (JSON leaves
 * U+007F, U+2028 and U+2029 as they are; they are written as \u escapes here.)
 */
export function quoteIfUnprintable(text: string): string {
  if (!/[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) return text;
  return JSON.stringify(text).replace(/[\u007f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
