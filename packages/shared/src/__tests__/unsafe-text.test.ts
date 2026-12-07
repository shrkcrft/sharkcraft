import { describe, expect, test } from 'bun:test';
import { escapeUnsafeTextChars, hasUnsafeTextChar, quoteIfUnprintable, shellCommentLines } from '../index.ts';

describe('the unsafe text class', () => {
  test('holds controls, separators, every bidi control, invisible and tag characters, and lone surrogates', () => {
    const unsafe = ['\n', '\t', '\u0000', '\u001b', '\u007f', '\u0085', '\u009b', '\u061c', '\u200b', '\u200d', '\u200e', '\u200f',
      '\u2028', '\u2029', '\u202a', '\u202e', '\u2060', '\u2064', '\u2066', '\u2069', '\ufeff', '\u{e0001}', '\u{e007f}', '\ud800', '\udfff'];
    for (const c of unsafe) expect(hasUnsafeTextChar(`a${c}b`)).toBe(true);
    // Every format and default-ignorable character too (soft hyphen, CGJ, Hangul fillers, Mongolian vowel
    // separator, deprecated format controls, annotation controls, ideographic variation selectors).
    for (const cp of [0x600, 0x6dd, 0x110bd, 0x2800, 0xfffc, 0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x180e, 0x206a, 0x206f, 0x3164, 0xffa0, 0xfff9, 0xfffb, 0xe0100, 0xe01ef]) {
      expect(hasUnsafeTextChar(`a${String.fromCodePoint(cp)}b`)).toBe(true);
    }
    // Emoji presentation selectors and ordinary text are not unsafe.
    for (const t of ['plain text', 'é ü ő', '日本', '\u{1f600}', 'a-b_c.d', '\u2764\ufe0f', 'a\u00a0b', '\u3000']) {
      expect(hasUnsafeTextChar(t)).toBe(false);
    }
  });

  test('escapes each unsafe character, astral ones by code point; keep leaves the listed ones', () => {
    expect(escapeUnsafeTextChars('a\u001bb\u202ec\u{e0001}d\u{1f600}')).toBe('a\\u001bb\\u202ec\\u{e0001}d\u{1f600}');
    expect(escapeUnsafeTextChars('a\tb\u001b', '\t')).toBe('a\tb\\u001b');
  });
});

describe('the display helpers use the class', () => {
  test('quoteIfUnprintable JSON-quotes C1, bidi and invisible characters as escapes', () => {
    expect(quoteIfUnprintable('plain')).toBe('plain');
    expect(quoteIfUnprintable('a\u009bb')).toBe('"a\\u009bb"');
    expect(quoteIfUnprintable('a\u202eb\u200bc')).toBe('"a\\u202eb\\u200bc"');
    expect(quoteIfUnprintable('a\nb')).toBe('"a\\nb"');
  });

  test('shellCommentLines splits on line breaks and escapes ESC, C1 and bidi; a tab stays', () => {
    expect(shellCommentLines('a\u001b[31mb\nc\u202ed\te')).toEqual(['# a\\u001b[31mb', '# c\\u202ed\te']);
  });
});
