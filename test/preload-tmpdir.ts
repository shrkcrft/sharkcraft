// Bun test preload — the temporary directory must not sit inside a project
// (wired via bunfig.toml `[test] preload`).
//
// Many tests build a fixture under `os.tmpdir()` and let the code under test
// walk up from it to a project root: `detectProjectRoot` stops at package.json,
// bun.lockb, pnpm-workspace.yaml, nx.json, tsconfig.base.json or .git, and the
// CCR store at a `.sharkcraft` directory. With TMPDIR inside a checkout, or
// under any directory that holds one of those markers, the walk leaves the
// fixture and dozens of tests fail for reasons that have nothing to do with the
// code. The supported environment is a TMPDIR with no marker in it or above it
// (the operating system's default temporary directory qualifies); any other is
// refused here, naming the marker, instead of failing tests one by one.
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';

const MARKERS = ['package.json', 'bun.lockb', 'pnpm-workspace.yaml', 'nx.json', 'tsconfig.base.json', '.git', '.sharkcraft'];

function markerAtOrAbove(start: string): string | undefined {
  let dir = start;
  while (true) {
    for (const m of MARKERS) {
      const p = nodePath.join(dir, m);
      if (existsSync(p)) return p;
    }
    const parent = nodePath.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const tmp = realpathSync(tmpdir());
const marker = markerAtOrAbove(tmp);
if (marker !== undefined) {
  throw new Error(
    `Unsupported temporary directory for the test suite: ${tmp} has the project marker ${marker} at or above it, ` +
      'so fixtures would resolve to that project. Unset TMPDIR (the system default) or point it at a fresh ' +
      'directory with no package.json, .git or .sharkcraft (etc.) in it or above it.',
  );
}
