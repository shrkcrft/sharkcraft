/** What `resolveVerificationCommandSet` found: commands, and what it could not build. */
export interface IVerificationCommandSet {
  readonly commands: readonly string[];
  /** One printable line per command or gate that could not be built: `<what>: nothing to run — <why>`. */
  readonly nothingToRun: readonly string[];
}
