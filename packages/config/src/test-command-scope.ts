/** What one `testCommands` template runs (AD-10′). */
export enum TestCommandScope {
  /** The selected spec files of one project: `{spec}` is repeated once per spec. */
  Specs = 'specs',
  /** The whole project; used for a project's selection that does not fit one command line. */
  Project = 'project',
}
