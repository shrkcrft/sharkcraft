import type { TestCommandScope } from '@shrkcrft/config';
import type { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import type { WorkspaceDisplayShell } from './workspace-display-shell.ts';

/**
 * A test command rendered from a local `testCommands` template. Nothing here
 * has been run. `argv` and `cwd` are the command; `display` is the same for a
 * POSIX shell (`cd <cwd> && <argv quoted>`).
 */
export interface ITestCommand {
  /** Position in the global command list (the caller's `commandIndex`); names the report `<index>.json`. */
  readonly index: number;
  readonly project: string;
  /** Absolute directory the command runs in. */
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly display: string;
  readonly displayShell: WorkspaceDisplayShell;
  readonly scope: TestCommandScope;
  /**
   * The spec files the command is expected to run, as selected (workspace
   * relative). For a `project`-scope command this is the whole selection the
   * command stands for, never a shortened list.
   */
  readonly expectedSpecs: readonly string[];
  /** The `id` of the template it came from. */
  readonly templateId: string;
  /**
   * The argv with every placeholder expanded EXCEPT `{report}`, which is the
   * literal text `{report}` (the selection id hashes it; WP5b's
   * `ITestCommand.template`). Equal to `argv` when the template writes no report.
   */
  readonly template: readonly string[];
  /** The report path the command writes; set only when the template holds `{report}`. */
  readonly report?: string;
  /** Always `not-checked`: a template's program is not looked up. */
  readonly binary: WorkspaceBinaryCheck.NotChecked;
  /** True only when the template writes a report; a command without one cannot be confirmed (NOT VERIFIED). */
  readonly confirmable: boolean;
  /** Set when `confirmable` is false: the template writes no `{report}`. */
  readonly unconfirmableReason?: string;
}
