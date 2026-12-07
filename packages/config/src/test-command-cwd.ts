/** The directory a `testCommands` template runs in. */
export enum TestCommandCwd {
  /** The workspace root. */
  Workspace = 'workspace',
  /** The root of the project that owns the specs. */
  Project = 'project',
}
