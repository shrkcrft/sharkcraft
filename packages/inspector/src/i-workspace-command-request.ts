import type { WorkspaceCommandKind } from './workspace-command-kind.ts';

/** One thing to run in the target workspace. */
export interface IWorkspaceCommandRequest {
  readonly kind: WorkspaceCommandKind;
  /** The script (`Script`) or binary (`Binary`) name. Unused by `Install`. */
  readonly name?: string;
  /** Arguments handed to the script or binary as they are. */
  readonly args?: readonly string[];
  /**
   * Path arguments, appended after `args`. A path that starts with `-` is
   * written `./-…` so it cannot read as an option; a path with a newline is
   * refused.
   */
  readonly paths?: readonly string[];
  /**
   * A workspace member, as its directory relative to the workspace root. For a
   * `Script` the member's own `package.json` must hold the script and the
   * manager's native member form is used; for a `Binary` it is the cwd.
   */
  readonly member?: string;
  /** `Install` only: install exactly what the lockfile says. */
  readonly frozen?: boolean;
}
