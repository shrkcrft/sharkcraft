/** How far a command's binary was checked. Present on `Binary` commands only. */
export enum WorkspaceBinaryCheck {
  /** Found in `node_modules/.bin`, looking from the command's cwd up to the workspace root. */
  Verified = 'verified',
  /** Yarn Plug'n'Play keeps no `node_modules/.bin`: the binary could not be checked. */
  Unverified = 'unverified',
  /** The command came from configuration, not from the builder. */
  NotChecked = 'not-checked',
}
