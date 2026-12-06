import type { WorkspaceBinaryCheck } from './workspace-binary-check.ts';

/** One resolved command and how far it was checked. */
export interface IVerificationCommandEntry {
  /** What is printed. A command that was not checked ends with {@link NOT_CHECKED_MARK}. */
  readonly command: string;
  /** `NotChecked` for configured / pack text the builder did not build; absent for a command the builder built or checked. */
  readonly check?: WorkspaceBinaryCheck;
}

/** What `resolveVerificationCommandSet` found: commands, and what it could not build. */
export interface IVerificationCommandSet {
  readonly commands: readonly string[];
  /** The same commands with their check state, for data that carries it (JSON). */
  readonly entries: readonly IVerificationCommandEntry[];
  /** One printable line per command or gate that could not be built: `<what>: nothing to run — <why>`. */
  readonly nothingToRun: readonly string[];
}
