/**
 * What `analyzeTestImpact` needs from the code graph, handed to it by the
 * caller. `inspector` sits below `graph` in the layer order, so the graph's
 * reverse closure, its generation and its freshness observation come in as an
 * object that `@shrkcrft/graph` builds (`createTestImpactGraphSource`); the
 * engine never imports the graph.
 *
 * Every path is project-relative and POSIX.
 */

/** How the index a result was derived from relates to the working tree. */
export type TestImpactIndexState =
  | 'current'
  | 'refreshed'
  | 'stale'
  | 'missing'
  | 'corrupt'
  | 'refresh-timed-out'
  | 'lock-timeout';

export interface ITestImpactIndex {
  state: TestImpactIndexState;
  /** Changes between the generation analyzed and the working tree when the analysis began. */
  behind: number;
  lastIndexedAt: string | null;
  /** Why the index was not refreshed or not usable, when the caller knows. */
  reason?: string;
}

/** One file a reverse closure reached. */
export interface ITestImpactClosureEntry {
  /** Edges on the shortest path from a root (1 = a direct importer). */
  distance: number;
  /** The root it was reached from at that distance; among tied roots, the smallest. */
  via: string;
  /** How many roots reach it at that same distance. */
  viaCount: number;
}

export interface ITestImpactClosure {
  /** Every file reached, except the roots. */
  reached: ReadonlyMap<string, ITestImpactClosureEntry>;
  /** True when `maxDepth` stopped the walk while the last layer still had unreached importers. */
  depthLimited: boolean;
}

/** A walk over file roots in one generation. */
export interface ITestImpactWalk {
  /** Is this file a node of that generation? */
  hasFile(path: string): boolean;
  /** The reverse closure of the roots (file roots only). */
  closure(roots: readonly string[], options: { maxDepth?: number }): ITestImpactClosure;
}

/** What the working tree did after the analysis began, against what it was then. */
export interface ITestImpactObservationResult {
  /** Configuration inputs (the tsconfig file, `package.json`, `project.json`) that changed. */
  configuration: readonly string[];
  /** Source files added, modified or deleted since the analysis began. */
  changes: ReadonlyArray<{
    path: string;
    state: 'added' | 'modified' | 'deleted';
    /** For an added or modified file: the files its imports resolve to now; absent when they could not be read. */
    imports?: readonly string[];
    /** For a deleted file: how many files imported it in the generation analyzed. */
    importers?: number;
  }>;
  /** True when the observation did not finish before the deadline. */
  timedOut?: boolean;
}

/** The analysis context (AD-3′): a generation and the first observation of its inputs. */
export interface ITestImpactObservation {
  /** The second, stat-only observation; `projectDirs` are the project directories of the files reached. */
  finish(scope: { projectDirs: readonly string[] }): ITestImpactObservationResult;
}

export interface ITestImpactGraphSource extends ITestImpactWalk {
  readonly index: ITestImpactIndex;
  /** What the walk follows and what it cannot see (printed in `analysis`). */
  readonly analysis: {
    readonly edgeKinds: readonly string[];
    readonly followsTypeOnly: boolean;
    readonly followsDynamic: boolean;
    readonly blindTo: readonly string[];
  };
  /** The graph's own test classification (the `test` tag; the same rule for a file not yet indexed). */
  isTestFile(path: string): boolean;
  /** The generation before the one analyzed, when it is still retained. */
  previous(): ITestImpactWalk | undefined;
  /** Unresolved imports whose specifier may name `path`. */
  unresolvedImportsNaming(path: string): ReadonlyArray<{ importer: string; specifier: string }>;
  /** Take the first observation, before the walk. `inputs` are the files the analysis starts from. */
  observe(inputs: readonly string[]): ITestImpactObservation;
  /** The root the graph was built over (paths are relative to it). */
  readonly projectRoot: string;
  /** The id of the generation analyzed; `undefined` when the snapshot names none (the index is then `stale`). */
  readonly generation: string | undefined;
  /**
   * The forward import closure of file roots in the generation analyzed: every file they import,
   * directly or not (the reverse walk run the other way). The roots themselves are not in it.
   */
  forwardClosure(roots: readonly string[]): ReadonlySet<string>;
  /** The SHA-1 the generation's fingerprint holds for a file; `undefined` when the generation does not have it. */
  fingerprintSha1(path: string): string | undefined;
  /** The SHA-1 of a file's content on disk now (the graph's fingerprint rule); `undefined` when it cannot be read. */
  fileSha1(path: string): string | undefined;
  /** The tsconfig files the import resolver reads for this root (project-relative), when they exist. */
  resolverConfigFiles(): readonly string[];
}
