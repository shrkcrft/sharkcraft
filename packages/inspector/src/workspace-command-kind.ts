/** What a `buildWorkspaceCommand` request asks for. */
export enum WorkspaceCommandKind {
  /** A script declared in `package.json`, with arguments. */
  Script = 'script',
  /** A binary a package put in `node_modules/.bin`. */
  Binary = 'binary',
  /** The manager's own install. */
  Install = 'install',
}
