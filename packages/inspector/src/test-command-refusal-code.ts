/** Why a project's selected specs got no test command (`uncommanded`). */
export enum TestCommandRefusalCode {
  /** No template for the project's executor and none marked `default`, for the scope the selection needs. */
  NoTemplate = 'no-template',
  /** The selection does not fit one command line and there is no `project`-scope template. */
  NoProjectTemplate = 'no-project-template',
  /** No spec was selected. */
  NoSpecs = 'no-specs',
  /** A spec path or another value holds a newline or control character. */
  UnsafeValue = 'unsafe-value',
  /** A spec path is absolute, has a `..` segment or a backslash, or the project root is not inside the workspace root. */
  UnsafePath = 'unsafe-path',
  /** The project's name would stand alone as an option (`-x`). */
  UnsafeProjectName = 'unsafe-project-name',
  /** The template writes `{report}` and the caller supplied no report path. */
  NoReportPath = 'no-report-path',
}
