import { GraphStore } from '../store/graph-store.ts';
import { GraphQueryApi } from './query-api.ts';

interface ICachedGraphApi {
  /** `<pointer seq>:<generation id>` — a new publication is a new key. */
  key: string;
  api: GraphQueryApi;
}

const CACHE = new Map<string, ICachedGraphApi>();
const MAX_ENTRIES = 4;

/**
 * Load the graph query API for a project, cached across calls keyed by the
 * current generation (its pointer sequence and id).
 *
 * The MCP server is long-lived and every graph tool used to re-read + re-parse
 * the ~12MB on-disk store and rebuild four in-memory indexes on EVERY request
 * (~30–165ms). A published generation never changes, and every refresh or
 * rebuild publishes a new one under a new pointer, so keying the cache on the
 * current pointer reloads exactly when another generation became current —
 * including when a SEPARATE process (a CLI `graph index`) published it. The
 * query API is read-only, so sharing one instance across calls is safe.
 *
 * Returns `null` when no index exists. NOTE: this caches the STORE, not
 * working-tree freshness — source-file edits are still detected per-query via
 * {@link GraphQueryApi.staleFilesAmong}; the two are orthogonal.
 */
export function loadGraphApiCached(projectRoot: string): GraphQueryApi | null {
  const store = new GraphStore(projectRoot);
  const ref = store.current();
  if (!ref || !store.exists()) {
    CACHE.delete(projectRoot);
    return null;
  }
  const key = `${ref.seq}:${ref.id}`;
  const hit = CACHE.get(projectRoot);
  if (hit && hit.key === key) return hit.api;
  const snap = store.loadSnapshot();
  const api = new GraphQueryApi(snap);
  if (!CACHE.has(projectRoot) && CACHE.size >= MAX_ENTRIES) {
    const oldest = CACHE.keys().next().value;
    if (oldest !== undefined) CACHE.delete(oldest);
  }
  const loaded = snap.generation ?? ref;
  CACHE.set(projectRoot, { key: `${loaded.seq}:${loaded.id}`, api });
  return api;
}

/** Drop all cached snapshots (tests / explicit invalidation). */
export function clearGraphApiCache(): void {
  CACHE.clear();
}
