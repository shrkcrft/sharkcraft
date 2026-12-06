/** Why `buildWorkspaceCommand` returned no command. */
export enum WorkspaceCommandRefusalCode {
  /** Several managers' lockfiles and no `packageManager` field. */
  AmbiguousPackageManager = 'ambiguous-package-manager',
  /** The script is not in the `package.json` it would run from. */
  ScriptMissing = 'script-missing',
  /** The binary is not in `node_modules/.bin` from the cwd up to the workspace root. */
  BinaryMissing = 'binary-missing',
  /** An install was asked for and the repository has neither a `packageManager` field nor a lockfile. */
  NoPackageManagerEvidence = 'no-package-manager-evidence',
  /** The workspace member has no readable `package.json`, or none that names it. */
  MemberUnusable = 'member-unusable',
  /** An argument holds a newline or another control character, which no argument position can carry safely. */
  PathHasNewline = 'path-has-newline',
  /** A workspace member's name, or a script name, is not safe to put on a command line. */
  UnsafeName = 'unsafe-name',
  /** The request itself is malformed (no name, a binary name that is a path, a member outside the root). */
  InvalidRequest = 'invalid-request',
}
