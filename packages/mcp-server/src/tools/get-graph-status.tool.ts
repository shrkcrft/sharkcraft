import { detectGraphFreshness, GraphStore, graphFreshnessBehind, graphFreshnessRemedy } from '@shrkcrft/graph';
import type { IToolDefinition } from '../server/tool-definition.ts';

const NEXT = 'shrk graph index';
const STALE_HINT = `Code-intelligence index is missing or stale. Run '${NEXT}' to build it.`;

/**
 * Read-only status for the on-disk code graph. Returns
 * { state: 'fresh' | 'stale' | 'corrupt' | 'missing' } and counters.
 * `corrupt` (store self-integrity) and `stale` (files changed on disk since
 * indexing) are orthogonal — a store can be digest-valid yet stale — so
 * precedence is corrupt > stale > fresh. On 'missing', `isError` +
 * `nextCommand` direct the caller to refresh.
 */
export const getGraphStatusTool: IToolDefinition = {
  name: 'get_graph_status',
  description:
    'Read-only status of the SharkCraft code-intelligence graph: state (fresh/stale/corrupt/missing), file/node/edge counts, and how many files changed/added/deleted since indexing. Returns nextCommand when stale or missing so the agent knows to refresh before trusting graph answers.',
  cliCommand: 'graph status',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler(_input, ctx) {
    const store = new GraphStore(ctx.inspection.projectRoot);
    if (!store.exists()) {
      return {
        isError: true,
        error: {
          code: 'graph-missing',
          message: STALE_HINT,
          details: { nextCommand: NEXT, state: 'missing' },
        },
      };
    }
    // One pinned generation: its manifest, its digest and its freshness. The
    // graph itself is not loaded (the counts are the manifest's).
    const ref = store.current()!;
    const verify = store.verifyDigest(ref);
    const snap = { manifest: store.readManifest(ref) };
    const fresh = detectGraphFreshness(ctx.inspection.projectRoot, { generation: ref });
    const sum = (r: Readonly<Record<string, number>>): number => Object.values(r).reduce((a, b) => a + b, 0);
    // Files AND workspace package entries — the same count `shrk graph status` reads.
    const behind = graphFreshnessBehind(fresh);
    const state = !verify.ok ? 'corrupt' : behind > 0 ? 'stale' : 'fresh';
    return {
      data: {
        schema: snap.manifest.schema,
        state,
        digestOk: verify.ok,
        fileCount: snap.manifest.filesIndexed,
        nodeCount: sum(snap.manifest.nodesByKind),
        edgeCount: sum(snap.manifest.edgesByKind),
        generation: ref.seq,
        nodesByKind: snap.manifest.nodesByKind,
        edgesByKind: snap.manifest.edgesByKind,
        workspacePackages: snap.manifest.workspacePackages,
        lastIndexedAt: snap.manifest.lastIndexedAt,
        lastIndexDurationMs: snap.manifest.lastIndexDurationMs,
        modifiedSinceIndex: fresh.modified.length,
        newSinceIndex: fresh.added.length,
        deletedSinceIndex: fresh.deleted.length,
        packagesChangedSinceIndex: fresh.packagesChanged.length,
        ...(fresh.packagesChanged.length > 0 ? { packagesChanged: fresh.packagesChanged } : {}),
        ...((fresh.configChanged?.length ?? 0) > 0 ? { configChanged: fresh.configChanged } : {}),
        ...(behind > 0 ? { nextCommand: graphFreshnessRemedy(fresh) } : {}),
        ...(verify.ok ? {} : { expectedDigest: verify.expected, actualDigest: verify.actual }),
      },
    };
  },
};
