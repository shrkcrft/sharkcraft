/**
 * Characters that make printed text show something other than what it holds:
 * C0 controls, DEL, C1 controls (ESC, CSI, NEL …), the line and paragraph
 * separators, every bidi control (U+061C, U+200E/F, U+202A–U+202E,
 * U+2066–U+2069), the zero-width and invisible formatting characters
 * (U+200B–U+200D, U+2060–U+2064, U+FEFF), the tag characters
 * (U+E0000–U+E007F) and lone surrogates.
 *
 * One class for every surface that refuses or escapes such text before it is
 * printed or put into a command line.
 */
const UNSAFE_TEXT =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

const UNSAFE_TEXT_GLOBAL = new RegExp(UNSAFE_TEXT.source, 'gu');

/** True when `text` holds a character of the unsafe class (line breaks and tabs included). */
export function hasUnsafeTextChar(text: string): boolean {
  return UNSAFE_TEXT.test(text);
}

/** `text` with every unsafe character written as `\uXXXX` (`\u{XXXXX}` above U+FFFF); `keep` lists characters left as they are. */
export function escapeUnsafeTextChars(text: string, keep = ''): string {
  return text.replace(UNSAFE_TEXT_GLOBAL, (c) => {
    if (keep.includes(c)) return c;
    const cp = c.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
  });
}
