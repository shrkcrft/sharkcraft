/** Which file made a directory a project (see `resolveOwningProject`). */
export enum OwningProjectSource {
  /** The directory holds a `project.json`. */
  ProjectJson = 'project-json',
  /** The directory holds a `package.json` (and no `project.json`). */
  PackageJson = 'package-json',
  /** No project directory contains the path: the workspace root owns it. */
  WorkspaceRoot = 'workspace-root',
}
