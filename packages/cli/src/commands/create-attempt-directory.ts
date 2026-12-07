import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import * as nodePath from 'node:path';

export type AttemptDirectoryResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Create `<root>/.sharkcraft/reports/tests/<selectionId>/<attemptId>/`, one component at a time, and only
 * when every component is (or becomes) a real directory under the real workspace root. A symbolic link in
 * any component, a component that is not a directory (`reports` as a file), or a failed mkdir creates
 * nothing further and is refused as `attempt-dir-not-canonical`, the name `tests confirm` gives it.
 */
export function createAttemptDirectory(workspaceRoot: string, selectionId: string, attemptId: string): AttemptDirectoryResult {
  const refuse = (why: string): AttemptDirectoryResult => ({
    ok: false,
    reason: `attempt-dir-not-canonical: ${why}; no attempt directory was created beyond what exists, and no command is printed`,
  });
  let current: string;
  try {
    current = realpathSync(workspaceRoot);
  } catch {
    return refuse('the workspace root cannot be resolved');
  }
  if (current !== nodePath.resolve(workspaceRoot)) return refuse('the workspace root is not a real path');
  for (const part of ['.sharkcraft', 'reports', 'tests', selectionId, attemptId]) {
    current = nodePath.join(current, part);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return refuse(`${part} cannot be examined`);
    }
    if (st === undefined) {
      try {
        mkdirSync(current);
      } catch (err) {
        return refuse(`${part} could not be created (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
      }
    } else if (st.isSymbolicLink()) {
      return refuse(`${part} is a symbolic link`);
    } else if (!st.isDirectory()) {
      return refuse(`${part} is not a directory`);
    }
  }
  return { ok: true };
}
