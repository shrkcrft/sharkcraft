/**
 * The lines of a shell comment for `text`: it is split on every line break
 * (`\n`, `\r`, U+2028, U+2029, `\v`, `\f`) and each line is prefixed, so text
 * that carries a line break can never start a live script line.
 */
export function shellCommentLines(text: string, prefix = '# '): string[] {
  return text.split(/\r\n|[\n\r\u2028\u2029\v\f]/).map((line) => `${prefix}${line}`);
}
