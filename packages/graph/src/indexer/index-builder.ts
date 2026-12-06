import type { IGraphManifest } from '../schema/manifest.ts';
import { GraphStore } from '../store/graph-store.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from './graph-refresh.ts';

export interface IIndexBuilderOptions {
  projectRoot: string;
  /** Override the ignore set. Adds to defaults; does not replace them. */
  extraIgnore?: readonly string[];
  /** Cap the number of files indexed. Useful for tests; 0 = unlimited. */
  maxFiles?: number;
}

export interface IFullIndexResult {
  manifest: IGraphManifest;
  durationMs: number;
}

/**
 * Build a full graph index and publish it as a new generation under
 * `<root>/.sharkcraft/graph/` (`graph index`). The full path of
 * {@link refreshGraphIndex}: under the writer lock, built apart, published by
 * the exclusive pointer link; readers keep the previous generation until then.
 * Throws when the lock cannot be taken or the build is superseded repeatedly.
 */
export function buildFullIndex(options: IIndexBuilderOptions): IFullIndexResult {
  const r = refreshGraphIndex({
    projectRoot: options.projectRoot,
    mode: GraphRefreshMode.Full,
    command: 'graph index',
    full: {
      ...(options.extraIgnore ? { extraIgnore: options.extraIgnore } : {}),
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    },
  });
  if (r.state !== GraphIndexState.Rebuilt || !r.generation) {
    throw new Error(`code-graph build did not publish (${r.state}${r.reason ? `: ${r.reason}` : ''}).`);
  }
  const manifest = r.manifest ?? new GraphStore(options.projectRoot).readManifest(r.generation);
  return { manifest, durationMs: r.durationMs };
}
