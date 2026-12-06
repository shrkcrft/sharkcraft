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
   * The report path for the command at `commandIndex` of the result (a project
   * yields one command, so `0`), or `undefined` when there is none to give.
   * Called only for a template that writes `{report}`.
   */
  readonly reportPathFor: (commandIndex: number) => string | undefined;
}
