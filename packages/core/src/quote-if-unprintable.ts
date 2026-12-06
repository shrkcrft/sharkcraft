/**
 * `text` as written when it is one plain line, JSON-quoted when it holds a
 * control character or a line break, so a reason line that names pack text
 * stays on one line and shows the control characters as escapes.
 */
export function quoteIfUnprintable(text: string): string {
  return /[\u0000-\u001f\u007f\u2028\u2029]/.test(text) ? JSON.stringify(text) : text;
}
