/** One node a reverse closure reached. */
export interface IReverseClosureEntry {
  id: string;
  /** Edges on the shortest path from a root (1 = a direct dependent). */
  distance: number;
  /** With attribution: the root it was reached from at that distance; among tied roots, the smallest id. */
  via?: string;
  /** With attribution: how many roots reach it at that same distance. */
  viaCount?: number;
}

/** What `GraphQueryApi.reverseClosure` returns. */
export interface IReverseClosure {
  /** Every reached node except the roots, by id. */
  reached: ReadonlyMap<string, IReverseClosureEntry>;
  /** Reached ids by distance (index 0 = distance 1), each layer sorted. */
  layers: ReadonlyArray<readonly string[]>;
  /** True when `maxDepth` stopped the walk while the last layer still had unreached dependents. */
  depthLimited: boolean;
}
