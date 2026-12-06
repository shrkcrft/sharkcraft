import type { OwningProjectSource } from './owning-project-source.ts';

/** The project a path belongs to. */
export interface IOwningProject {
  /** Project name: `project.json`'s `name`, then `package.json`'s, then the directory name. */
  readonly name: string;
  /** Absolute project directory. */
  readonly absoluteRoot: string;
  /** Project directory relative to the workspace root, `/`-separated; `.` for the root. */
  readonly root: string;
  readonly source: OwningProjectSource;
}
