import {
  detectGraphFreshness,
  GraphIndexState,
  GraphQueryApi,
  GraphRefreshMode,
  GraphStore,
  graphFreshnessBehind,
  graphFreshnessRemedy,
  type IGraphFreshness,
  type IGraphRefreshResult,
  isGraphStoreCorruptError,
  refreshGraphIndex,
} from '@shrkcrft/graph';
import { flagBool, type ParsedArgs } from '../command-registry.ts';
import { asJson } from '../output/format-output.ts';

/**
 * T1: a graph read answers within this budget from process start, complete or
 * NOT VERIFIED (the refresh is cooperative; its measured overshoot is stated
 * in the release notes). `SHRK_GRAPH_READ_BUDGET_MS` overrides it.
 */
const READ_BUDGET_MS = 10_000;
/** Time kept after the refresh for building the query indexes, the query and the output. */
const QUERY_RESERVE_MS = 1_500;
/** A process younger than this when the read starts is a fresh CLI invocation. */
const FRESH_PROCESS_MS = 8_000;

const MISSING_HINT = `Index is missing or stale. Run 'shrk graph index' to build it.`;
const CORRUPT_HINT = 'code graph store is corrupt — run `shrk graph index` to rebuild.';

/** How the index a read answered from relates to the working tree. */
export interface IGraphIndexReport {
  state: GraphIndexState | 'unchecked-stale';
  /** Pointer sequence of the generation answered from. */
  generation?: number;
  /** Changes between that generation and the working tree when the answer was computed. */
  behind: number;
  /** Files the refresh re-indexed (state `refreshed`). */
  refreshed?: number;
  reason?: string;
  nextCommand?: string;
}

/** One graph read: the API it answers from and whether that answer is verified. */
export interface IGraphReadContext {
  readonly api: GraphQueryApi;
  readonly verified: boolean;
  readonly index: IGraphIndexReport;
  /** Fields every JSON answer carries: `index`, and `verified: false` when not verified. */
  json(): Record<string, unknown>;
  /** A successful exit becomes 2 (ran, proved nothing) when the answer is not verified. */
  settle(exit: number): number;
}

/**
 * Open the code graph for a read verb (`search`, `context`, `impact`, `hubs`,
 * `importers`, `callers`, `path`) — THE read path, so every verb answers from
 * one pinned generation and says how it relates to the working tree:
 *
 *  - by default the index is refreshed first, within the T1 budget; a refresh
 *    that cannot finish (too large, configuration changed, deadline, lock) is
 *    dropped and the answer is NOT VERIFIED, with the command that fixes it;
 *  - with `--no-refresh` / `SHRK_GRAPH_NO_REFRESH` nothing is written, the
 *    freshness check still runs, and an index behind the tree is NOT VERIFIED.
 *
 * The refreshed graph is reused in memory (one load per command). Returns
 * undefined when there is no usable index (the message and exit are already
 * printed; the caller returns 1).
 */
export function openGraphForRead(
  args: ParsedArgs,
  cwd: string,
  wantJson: boolean,
  verb: string,
): IGraphReadContext | undefined {
  const noRefresh =
    flagBool(args, 'no-refresh') || (process.env['SHRK_GRAPH_NO_REFRESH'] ?? '').trim().length > 0;
  try {
    if (noRefresh) return openWithoutRefresh(cwd, wantJson);
    const budget = Number(process.env['SHRK_GRAPH_READ_BUDGET_MS'] ?? '') || READ_BUDGET_MS;
    // In a fresh CLI process the budget counts from process start (start-up is
    // part of T1); in a long-lived process (watch mode, an embedding caller,
    // a test runner) it counts from this call.
    const now = Date.now();
    const origin = performance.timeOrigin;
    const started = Number.isFinite(origin) && now - origin < FRESH_PROCESS_MS ? origin : now;
    const r = refreshGraphIndex({
      projectRoot: cwd,
      mode: GraphRefreshMode.Read,
      command: `graph ${verb}`,
      deadline: started + budget - QUERY_RESERVE_MS,
      keepSnapshot: true,
    });
    return fromRefresh(r, cwd, wantJson);
  } catch (err) {
    if (isGraphStoreCorruptError(err)) {
      emitUnusable(wantJson, 'corrupt', CORRUPT_HINT);
      return undefined;
    }
    throw err;
  }
}

function fromRefresh(r: IGraphRefreshResult, cwd: string, wantJson: boolean): IGraphReadContext | undefined {
  if (r.state === GraphIndexState.Corrupt) {
    emitUnusable(wantJson, 'corrupt', r.reason ? `${CORRUPT_HINT} (${r.reason})` : CORRUPT_HINT);
    return undefined;
  }
  if (r.state === GraphIndexState.Missing || r.generation === undefined) {
    emitUnusable(wantJson, 'missing', MISSING_HINT);
    return undefined;
  }
  const store = new GraphStore(cwd);
  const api = new GraphQueryApi(r.snapshot ?? store.loadGeneration(r.generation));
  const answeredCurrent =
    r.state === GraphIndexState.Current || r.state === GraphIndexState.Refreshed || r.state === GraphIndexState.Rebuilt;
  if (r.state === GraphIndexState.Refreshed) {
    const n = r.updated.length + r.deleted.length;
    if (n > 0) process.stderr.write(`(refreshed, ${n} file${n === 1 ? '' : 's'})\n`);
  }
  const behind = answeredCurrent ? 0 : r.freshness ? graphFreshnessBehind(r.freshness) : 0;
  const index: IGraphIndexReport = {
    state: r.state,
    generation: r.generation.seq,
    behind,
    ...(r.state === GraphIndexState.Refreshed ? { refreshed: r.updated.length + r.deleted.length } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(!answeredCurrent ? { nextCommand: r.freshness ? graphFreshnessRemedy(r.freshness) : 'shrk graph index' } : {}),
  };
  if (!answeredCurrent) noticeNotVerified(index);
  return context(api, answeredCurrent, index);
}

function openWithoutRefresh(cwd: string, wantJson: boolean): IGraphReadContext | undefined {
  const store = new GraphStore(cwd);
  const ref = store.current();
  if (!ref || !store.exists()) {
    emitUnusable(wantJson, 'missing', MISSING_HINT);
    return undefined;
  }
  // Freshness is measured against the generation that is then loaded.
  const f: IGraphFreshness = detectGraphFreshness(cwd, { generation: ref });
  const api = new GraphQueryApi(store.loadGeneration(ref));
  const behind = f.hasIndex ? graphFreshnessBehind(f) : 0;
  const verified = f.hasIndex && behind === 0;
  const index: IGraphIndexReport = {
    state: verified ? GraphIndexState.Current : 'unchecked-stale',
    generation: ref.seq,
    behind,
    ...(!verified
      ? {
          reason: f.hasIndex ? 'refresh disabled (--no-refresh / SHRK_GRAPH_NO_REFRESH)' : (f.unreadable ?? 'not measurable'),
          nextCommand: graphFreshnessRemedy(f),
        }
      : {}),
  };
  if (!verified) noticeNotVerified(index);
  return context(api, verified, index);
}

function context(api: GraphQueryApi, verified: boolean, index: IGraphIndexReport): IGraphReadContext {
  return {
    api,
    verified,
    index,
    json: () => ({ index, ...(verified ? {} : { verified: false }) }),
    settle: (exit) => (exit === 0 && !verified ? 2 : exit),
  };
}

function noticeNotVerified(index: IGraphIndexReport): void {
  process.stderr.write(
    `NOT VERIFIED: the index is ${index.behind} change(s) behind the working tree and was not refreshed` +
      `${index.reason ? ` (${index.state}: ${index.reason})` : ` (${index.state})`}` +
      `${index.nextCommand ? ` — run \`${index.nextCommand}\`` : ''}.\n`,
  );
}

function emitUnusable(wantJson: boolean, state: 'missing' | 'corrupt', message: string): void {
  if (wantJson) {
    process.stdout.write(asJson({ ok: false, state, nextCommand: 'shrk graph index', message }) + '\n');
  } else {
    process.stderr.write(message + '\n');
  }
}
