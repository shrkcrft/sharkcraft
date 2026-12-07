import { hasUnsafeTextChar } from '@shrkcrft/shared';

/** Outside single quotes: plain word characters, spaces, and the `"<placeholder>"` convention. */
const OUTSIDE = /^(?:[A-Za-z0-9_@%+=:,./\- ]|"<[A-Za-z][A-Za-z -]*>")*$/;

/**
 * A command string read back from a stored file (`bundle.json` command hints)
 * is repo data. It is shown only when it is a `shrk ...` line whose words are
 * plain: outside single quotes only word characters, spaces and `"<placeholder>"`
 * words, and no single-quoted segment holding a quote or an unsafe character
 * (line break, control, bidi). Anything else returns `null`.
 */
export function plainStoredCommand(text: string): string | null {
  if (!text.startsWith('shrk ') || hasUnsafeTextChar(text)) return null;
  const parts = text.split("'");
  if (parts.length % 2 === 0) return null;
  for (let i = 0; i < parts.length; i += 2) if (!OUTSIDE.test(parts[i]!)) return null;
  return text;
}
