/** A project whose selected specs are rendered into commands. */
export interface ITestCommandProject {
  readonly name: string;
  /** Project directory relative to the workspace root, `/`-separated; `.` for the root. */
  readonly root: string;
  /** Absolute project directory. */
  readonly absoluteRoot: string;
  /** `targets.test.executor` of its `project.json`; absent for a `package.json`-only project (`readProjectTestExecutor`). */
  readonly executor?: string;
}
