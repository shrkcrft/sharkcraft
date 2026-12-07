/** The placeholders a `testCommands` argv element may hold (written `{name}`). */
export enum TestCommandPlaceholder {
  /** One spec path. An element holding it is repeated once per spec. */
  Spec = 'spec',
  /** The project's name. */
  Project = 'project',
  /** The project's root directory, relative to the command's cwd. */
  ProjectRoot = 'projectRoot',
  /** The path the command writes its machine-readable report to. */
  Report = 'report',
}
