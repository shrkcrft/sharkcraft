/** A standard gate a printer may ask the repository's own scripts for. */
export enum WorkspaceGate {
  Test = 'test',
  Typecheck = 'typecheck',
  Build = 'build',
  Install = 'install',
  /** The repository's own pre-release gate: a `release:preflight` script, if it has one. */
  ReleasePreflight = 'release-preflight',
}
