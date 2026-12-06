import type { ITestCommandArgPart } from './i-test-command-arg-part.ts';
import { TestCommandPlaceholder } from './test-command-placeholder.ts';

const KNOWN = new Set<string>(Object.values(TestCommandPlaceholder));

/**
 * THE parser of a `testCommands` argv element: the config schema and the
 * renderer both read an element through it, so a template that loads is one the
 * renderer can read. Literal text and `{name}` placeholders; a `{` or `}` that
 * is not part of a complete known placeholder is an error (there is no escape:
 * braces are reserved).
 */
export function parseTestCommandArg(
  arg: string,
): { readonly ok: true; readonly parts: readonly ITestCommandArgPart[] } | { readonly ok: false; readonly reason: string } {
  const parts: ITestCommandArgPart[] = [];
  let text = '';
  let i = 0;
  while (i < arg.length) {
    const ch = arg[i]!;
    if (ch === '}') {
      return { ok: false, reason: `a stray "}" in ${JSON.stringify(arg)}` };
    }
    if (ch !== '{') {
      text += ch;
      i += 1;
      continue;
    }
    const close = arg.indexOf('}', i + 1);
    const inner = close < 0 ? undefined : arg.slice(i + 1, close);
    if (inner === undefined || inner.includes('{')) {
      return { ok: false, reason: `a malformed placeholder in ${JSON.stringify(arg)} (an unclosed "{")` };
    }
    if (!KNOWN.has(inner)) {
      return {
        ok: false,
        reason: `an unknown placeholder "{${inner}}" in ${JSON.stringify(arg)} (known: ${[...KNOWN].map((k) => `{${k}}`).join(', ')})`,
      };
    }
    if (text.length > 0) parts.push({ text });
    text = '';
    parts.push({ placeholder: inner as TestCommandPlaceholder });
    i = close + 1;
  }
  if (text.length > 0) parts.push({ text });
  return { ok: true, parts };
}
