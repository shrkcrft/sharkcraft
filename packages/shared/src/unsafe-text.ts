/**
 * Characters that make printed text show something other than what it holds: every control character (C0,
 * DEL, C1), every format character (`\p{Cf}`: the bidi controls, zero-width characters, the soft hyphen, tag
 * characters …), the line and paragraph separators, lone surrogates, and every other default-ignorable code
 * point (Hangul fillers, combining grapheme joiner, variation selectors U+E0100–U+E01EF …), the braille
 * blank U+2800 and the object replacement character U+FFFC. The emoji
 * variation selectors U+FE00–U+FE0F are text: they only choose how the character before them is drawn.
 *
 * One class for every surface that refuses or escapes such text before it is printed or put into a command line.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u2800\uFFFC]|(?![\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}/u;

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
