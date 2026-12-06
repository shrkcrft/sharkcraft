/**
 * What a generated CI file needs to know about the repository's toolchain:
 * built once from the workspace by `buildCiToolchain`, so no provider template
 * spells a package manager of its own.
 */
export interface ICiToolchain {
  /** The repository's package manager (`npm`, `pnpm`, `yarn`, `bun`). */
  readonly manager: string;
  /** Container image for providers that run in one (GitLab, Bitbucket, Jenkins). */
  readonly image: string;
  /** GitHub Actions steps (YAML lines, indented for a job's `steps:`) that install the runtime. */
  readonly githubSetup: readonly string[];
  /** Azure Pipelines steps (YAML lines, indented for a job's `steps:`) that install the runtime. */
  readonly azureSetup: readonly string[];
  /** Shell lines to run before the install (`corepack enable`, …). */
  readonly prepare: readonly string[];
  /** The frozen-lockfile install, as one shell line run from the repository root. */
  readonly install: string;
  /** `shrk <args>` as one shell line run from the repository root. */
  readonly shrk: (args: string) => string;
  /** One of the repository's own scripts as a shell line, or `undefined` when its `package.json` has none. */
  readonly script: (name: string, args?: readonly string[]) => string | undefined;
  /** Why a step the scaffold would have written is absent (printed by the caller). */
  readonly nothingToRun: readonly string[];
}
