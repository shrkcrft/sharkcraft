import type { TestCommandCwd } from './test-command-cwd.ts';
import type { TestCommandScope } from './test-command-scope.ts';

/**
 * One `testCommands[]` entry of the LOCAL `sharkcraft.config.*` (AD-10′).
 * A pack, a preset or any other plane cannot contribute one.
 *
 * Exactly one of `executor` / `default`. `executor` is the Nx executor of a
 * project's `test` target (`@nx/vitest:test`); `default: true` is the fallback
 * for a project whose executor has no template.
 */
export interface ITestCommandTemplate {
  readonly id: string;
  readonly executor?: string;
  readonly default?: true;
  readonly scope: TestCommandScope | 'specs' | 'project';
  readonly cwd: TestCommandCwd | 'workspace' | 'project';
  /**
   * The program and its arguments, one element each; never joined and split
   * again. `{spec}`, `{project}`, `{projectRoot}` and `{report}` are the only
   * placeholders; a brace that is not one of them is a configuration error.
   */
  readonly argv: readonly string[];
}
