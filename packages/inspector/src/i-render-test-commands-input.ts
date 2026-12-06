import type { ITestCommandTemplate } from '@shrkcrft/config';
import type { ITestCommandProject } from './i-test-command-project.ts';

/** What `renderTestCommands` reads. All of it is data; nothing is looked up on disk. */
export interface IRenderTestCommandsInput {
  /** Absolute workspace root (the cwd of a `workspace` template). */
  readonly workspaceRoot: string;
  readonly project: ITestCommandProject;
  /** The project's selected spec files, workspace relative and `/`-separated. */
  readonly specs: readonly string[];
  /** The local `testCommands` (never a pack's). */
  readonly templates: readonly ITestCommandTemplate[];
  /**
   * The position, in the caller's one global command list, of the command this
   * call produces (a call yields at most one command). WP5c numbers the commands
   * of ALL projects `0, 1, 2, …` in print order and passes each project's index
   * here, because the report is named `<index>.json` (§21.4): calling every
   * project with 0 would make them collide.
   */
  readonly commandIndex: number;
  /**
   * The report path of the command at `commandIndex` (`attemptReportPath`), or
   * `undefined` when there is none. It must be ABSOLUTE: a relative one would
   * land under the command's cwd, so it is refused (`no-report-path`). Called
   * only for a template that writes `{report}`.
   */
  readonly reportPathFor: (commandIndex: number) => string | undefined;
}
