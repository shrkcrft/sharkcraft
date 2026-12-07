import type { IGraphManifest } from '../schema/manifest.ts';
import type { IGraphSnapshot } from '../schema/graph-snapshot.ts';
import type { IGenerationRef, IGenerationWriter } from '../store/generation-store.ts';
import { GraphStoreUnsafeLayout, PublishOutcome } from '../store/generation-store.ts';
import { GraphStore } from '../store/graph-store.ts';
import { acquireWriterLock, LockAcquireOutcome, removeLockLeftovers } from '../store/writer-lock.ts';
import { checkGraphDeadline, type GraphDeadline, isGraphDeadlineExceeded } from './graph-deadline.ts';
import {
  buildGraphInMemory,
  type IFullBuildOptions,
  type IInMemoryGraph,
  manifestFieldsOf,
  readGraphBuildInputs,
} from './graph-build.ts';
import { applyIncrementalUpdate, GraphInputsChangedDuringRefresh, type IIncrementalStats } from './graph-incremental.ts';
import { detectGraphFreshness, graphFreshnessBehind, type IGraphFreshness } from './incremental-updater.ts';

/** What a reader or writer can say about the index it used. */
export enum GraphIndexState {
  /** The pinned generation matches the working tree; nothing was written. */
  Current = 'current',
  /** A refresh published a new generation that matches the tree as read. */
  Refreshed = 'refreshed',
  /** A full build published a new generation. */
  Rebuilt = 'rebuilt',
  /** Behind the tree and not refreshed (too large for a read, configuration changed, or superseded). */
  Stale = 'stale',
  Missing = 'missing',
  Corrupt = 'corrupt',
  /** The refresh did not finish before its deadline; nothing was published. */
  RefreshTimedOut = 'refresh-timed-out',
  /** Another writer held the lock until the deadline. */
  LockTimeout = 'lock-timeout',
}

export enum GraphRefreshMode {
  /** A read verb's refresh: bounded by a deadline, never a full rebuild. */
  Read = 'read',
  /** `graph index --changed`: incremental, or a full build past the crossover / on a configuration change. */
  Changed = 'changed',
  /** `graph index`: always a full build. */
  Full = 'full',
}

export interface IGraphRefreshRequest {
  projectRoot: string;
  mode: GraphRefreshMode;
  /** Recorded with the writer (which command is writing). */
  command: string;
  /** Absolute epoch ms; bounds the lock wait too. Undefined: no deadline. */
  deadline?: GraphDeadline;
  /** Lock wait when there is no deadline (default 10 minutes). */
  lockWaitMs?: number;
  /** Read mode: a drift larger than this is not attempted (answer NOT VERIFIED at once). */
  readDriftLimit?: number;
  /** Changed mode: a drift larger than this takes the full build (default: 60 % of the indexed files); each deleted file counts 1.5. */
  crossoverFiles?: number;
  /** Explicit paths instead of a freshness walk (`--since`, `updateChanged`). */
  explicit?: { changed: readonly string[]; deleted: readonly string[] };
  /** Return the published (or pinned) graph in memory, so the caller does not load it again. */
  keepSnapshot?: boolean;
  full?: IFullBuildOptions;
}

export interface IGraphRefreshResult {
  state: GraphIndexState;
  /** The generation to analyze: the new one, or the pinned one when nothing was published. */
  generation?: IGenerationRef;
  /** `generation` in memory, when `keepSnapshot` and it was loaded or built. */
  snapshot?: IGraphSnapshot;
  manifest?: IGraphManifest;
  /** The freshness measured against the pinned generation before acting. */
  freshness?: IGraphFreshness;
  updated: string[];
  deleted: string[];
  skipped: string[];
  restitched: string[];
  durationMs: number;
  reason?: string;
  /** Wall time per phase (ms), for the deadline overshoot measurements. */
  phasesMs: Record<string, number>;
  /** The incremental update's counts and step timings, when one ran. */
  updateStats?: IIncrementalStats;
}

/**
 * Default bounds (set from the post-optimization measurements, plan §16, M-d).
 * `SHRK_GRAPH_READ_DRIFT_LIMIT` / `SHRK_GRAPH_CROSSOVER_FILES` override them
 * (used to measure both paths at every drift size).
 */
export const GRAPH_READ_DRIFT_LIMIT = 2000;
/**
 * The full build replaces the incremental refresh when the drift exceeds this
 * share of the indexed files. Measured on 50,570 files (M-d): the incremental
 * refresh of a 23,675-file drift (47 %) took 27 s, a full build 38–42 s.
 */
export const GRAPH_CROSSOVER_SHARE = 0.6;
/**
 * Each deleted file counts this much toward the crossover comparison (the plain
 * count is what the read drift limit and the result report). Measured on NGE:
 * deletion-heavy drifts tie between the two paths near 40 % of the indexed
 * files, while modification- and addition-heavy ones still favour the
 * incremental refresh at 75 %. `SHRK_GRAPH_CROSSOVER_FILES` and
 * `crossoverFiles` are thresholds in these weighted units.
 */
export const GRAPH_CROSSOVER_DELETION_WEIGHT = 1.5;

function envNumber(name: string): number | undefined {
  const v = Number(process.env[name] ?? '');
  return Number.isFinite(v) && v > 0 ? v : undefined;
}
const DEFAULT_LOCK_WAIT_MS = 10 * 60 * 1000;
/** Pruning is skipped when less than this remains before the deadline. */
const PRUNE_MARGIN_MS = 500;

/**
 * THE writer entry point of the code graph — every refresh and build goes
 * through it: a read verb's bounded refresh, `graph index --changed` and
 * `graph index` (also under `--watch`).
 *
 * Under the writer lock, a writer registers, confirms the pointer it builds on,
 * builds a generation apart and publishes it with the exclusive pointer link.
 * Past the deadline it stops between units and publishes nothing. When the
 * tree already matches the pinned generation nothing is written (no lock, no
 * new pointer, no new generation).
 */
export function refreshGraphIndex(req: IGraphRefreshRequest): IGraphRefreshResult {
  const t0 = Date.now();
  const phases: Record<string, number> = {};
  let phaseStart = t0;
  const mark = (name: string): void => {
    const now = Date.now();
    phases[name] = (phases[name] ?? 0) + (now - phaseStart);
    phaseStart = now;
  };
  const result = (state: GraphIndexState, extra: Partial<IGraphRefreshResult> = {}): IGraphRefreshResult => ({
    state,
    updated: [],
    deleted: [],
    skipped: [],
    restitched: [],
    ...extra,
    durationMs: Date.now() - t0,
    phasesMs: phases,
  });
  const store = new GraphStore(req.projectRoot);
  const deadline = req.deadline;

  let ref: IGenerationRef | undefined;
  try {
    ref = store.current();
  } catch (err) {
    if (req.mode === GraphRefreshMode.Read) return result(GraphIndexState.Corrupt, { reason: (err as Error).message });
  }
  if (req.mode === GraphRefreshMode.Full || (ref === undefined && req.mode === GraphRefreshMode.Changed)) {
    return locked(store, req, t0, (writerBase) => fullBuild(store, req, writerBase, mark), result);
  }
  if (ref === undefined) return result(GraphIndexState.Missing);

  let freshness: IGraphFreshness | undefined;
  const measure = (at: IGenerationRef): IGraphFreshness | undefined => {
    // Explicit paths replace the file walk, never the configuration check: a
    // generation must not be stamped with a configuration it did not apply.
    const f = detectGraphFreshness(req.projectRoot, { generation: at, deadline, configOnly: req.explicit !== undefined });
    mark('freshness');
    return f;
  };
  try {
    freshness = measure(ref);
  } catch (err) {
    if (isGraphDeadlineExceeded(err)) return result(GraphIndexState.RefreshTimedOut, { generation: ref, reason: 'freshness walk' });
    throw err;
  }
  if (freshness && !freshness.hasIndex) {
    if (req.mode === GraphRefreshMode.Read) {
      return result(GraphIndexState.Corrupt, { generation: ref, freshness, reason: freshness.unreadable });
    }
    return locked(store, req, t0, (writerBase) => fullBuild(store, req, writerBase, mark), result);
  }
  if (!req.explicit && freshness && graphFreshnessBehind(freshness) === 0) {
    return result(GraphIndexState.Current, { generation: ref, freshness });
  }
  const needsFull = (f: IGraphFreshness | undefined): boolean =>
    f !== undefined && (f.packagesChanged.length > 0 || (f.configChanged?.length ?? 0) > 0);
  const driftOf = (f: IGraphFreshness | undefined): number =>
    req.explicit
      ? req.explicit.changed.length + req.explicit.deleted.length
      : f
        ? f.modified.length + f.added.length + f.deleted.length + (f.assetsChanged?.length ?? 0)
        : 0;
  const crossoverDriftOf = (f: IGraphFreshness | undefined): number =>
    req.explicit
      ? req.explicit.changed.length + req.explicit.deleted.length * GRAPH_CROSSOVER_DELETION_WEIGHT
      : f
        ? f.modified.length +
          f.added.length +
          f.deleted.length * GRAPH_CROSSOVER_DELETION_WEIGHT +
          (f.assetsChanged?.length ?? 0)
        : 0;
  if (req.mode === GraphRefreshMode.Read) {
    if (needsFull(freshness)) {
      return result(GraphIndexState.Stale, {
        generation: ref,
        freshness,
        reason: 'the graph configuration changed (tsconfig path aliases or workspace packages); a full `shrk graph index` is needed',
      });
    }
    const limit = req.readDriftLimit ?? envNumber('SHRK_GRAPH_READ_DRIFT_LIMIT') ?? GRAPH_READ_DRIFT_LIMIT;
    if (driftOf(freshness) > limit) {
      return result(GraphIndexState.Stale, {
        generation: ref,
        freshness,
        reason: `${driftOf(freshness)} changed files exceed what a read refreshes (${limit}); run \`shrk graph index --changed\``,
      });
    }
  }

  const lockDeadline = deadline ?? t0 + (req.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
  let acq: ReturnType<typeof acquireWriterLock>;
  try {
    store.generations.assertSafeLayout();
    acq = acquireWriterLock(store.storeDir, req.command, lockDeadline);
  } catch (err) {
    if (req.mode === GraphRefreshMode.Read && isWriteFailure(err)) {
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: writeFailureReason(err) });
    }
    throw err;
  }
  mark('lock');
  if (acq.outcome !== LockAcquireOutcome.Acquired) {
    return result(GraphIndexState.LockTimeout, { generation: ref, freshness, reason: lockHeldReason(store, acq) });
  }
  let writer: IGenerationWriter | undefined;
  try {
    // Another writer may have published while this one waited: measure again.
    const cur = store.current();
    if (cur && cur.id !== ref.id) {
      ref = cur;
      freshness = measure(ref);
      if (!req.explicit && freshness && graphFreshnessBehind(freshness) === 0) {
        return result(GraphIndexState.Current, { generation: ref, freshness });
      }
    }
    if (req.mode === GraphRefreshMode.Read && needsFull(freshness)) {
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: 'the graph configuration changed; a full `shrk graph index` is needed' });
    }
    if (
      req.mode === GraphRefreshMode.Changed &&
      (needsFull(freshness) ||
        crossoverDriftOf(freshness) >
          (req.crossoverFiles ??
            envNumber('SHRK_GRAPH_CROSSOVER_FILES') ??
            Math.max(1000, Math.floor((freshness?.indexedFiles ?? 0) * GRAPH_CROSSOVER_SHARE))))
    ) {
      const built = fullBuildUnderLock(store, req, mark);
      return result(built.state, { ...built.extra, freshness });
    }

    writer = store.generations.beginGeneration(req.command);
    if (!store.generations.confirmBase(ref)) {
      store.generations.abandon(writer);
      writer = undefined;
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: 'superseded by another writer' });
    }
    const base = store.loadGeneration(ref, () => checkGraphDeadline(deadline, 'load'));
    mark('load');
    const inputs = readGraphBuildInputs(req.projectRoot);
    const delta = req.explicit ?? {
      changed: [...freshness!.modified, ...freshness!.added],
      deleted: freshness!.deleted,
      touched: freshness!.touched ?? [],
    };
    const out = applyIncrementalUpdate(base, delta, req.projectRoot, inputs, deadline);
    mark('update');
    if (out.updated.length === 0 && out.deleted.length === 0 && out.restitched.length === 0) {
      // Nothing changed in the graph (only touched files): publish nothing.
      store.generations.abandon(writer);
      writer = undefined;
      return result(GraphIndexState.Current, {
        generation: ref,
        freshness,
        skipped: out.skipped,
        manifest: base.manifest,
        ...(req.keepSnapshot ? { snapshot: { ...base, generation: ref } } : {}),
      });
    }
    checkGraphDeadline(deadline, 'summaries');
    const fields = manifestFieldsOf(out.graph, req.projectRoot, Date.now() - t0);
    mark('summaries');
    const manifest = store.writeGeneration(
      writer,
      out.graph.nodes.values(),
      out.graph.edges.values(),
      out.graph.files.values(),
      fields,
      () => checkGraphDeadline(deadline, 'write'),
    );
    mark('write');
    checkGraphDeadline(deadline, 'publish');
    const pub = store.generations.publish(writer, ref.seq);
    mark('publish');
    if (pub.outcome !== PublishOutcome.Published) {
      store.generations.abandon(writer);
      writer = undefined;
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: 'superseded by another writer' });
    }
    writer = undefined;
    if (deadline === undefined || deadline - Date.now() > PRUNE_MARGIN_MS) {
      store.generations.prune();
      mark('prune');
    }
    return result(GraphIndexState.Refreshed, {
      generation: pub.ref,
      freshness,
      manifest,
      updated: out.updated,
      deleted: out.deleted,
      skipped: out.skipped,
      restitched: out.restitched,
      updateStats: out.stats,
      ...(req.keepSnapshot ? { snapshot: snapshotOf(out.graph, manifest, pub.ref!) } : {}),
    });
  } catch (err) {
    if (writer) store.generations.abandon(writer);
    if (isGraphDeadlineExceeded(err)) {
      return result(GraphIndexState.RefreshTimedOut, { generation: ref, freshness, reason: err.phase });
    }
    if (err instanceof GraphInputsChangedDuringRefresh) {
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: `${err.message}; run it again` });
    }
    if (req.mode === GraphRefreshMode.Read && isWriteFailure(err)) {
      return result(GraphIndexState.Stale, { generation: ref, freshness, reason: writeFailureReason(err) });
    }
    throw err;
  } finally {
    acq.lock!.release();
    removeLockLeftovers(store.storeDir);
  }
}

/**
 * The store could not be written (permissions, a read-only mount, a
 * filesystem without hard links, a symbolic link in the store's path). A read
 * then answers NOT VERIFIED with the reason instead of failing.
 */
function isWriteFailure(err: unknown): boolean {
  if (err instanceof GraphStoreUnsafeLayout || (err as { name?: unknown } | null)?.name === 'GraphStoreUnsafeLayout') {
    return true;
  }
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code);
}

function writeFailureReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return `the index could not be refreshed (${code ?? (err as Error).message}); answers stay NOT VERIFIED until \`shrk graph index\` succeeds`;
}

function lockHeldReason(store: GraphStore, acq: ReturnType<typeof acquireWriterLock>): string {
  return (
    `the writer lock ${store.storeDir}/writer.lock is held by pid ${acq.heldBy?.pid ?? '?'} ` +
    `(${acq.heldBy?.command ?? 'unreadable record'}); if no such writer runs, delete .sharkcraft/graph and run \`shrk graph index\``
  );
}

function snapshotOf(graph: IInMemoryGraph, manifest: IGraphManifest, ref: IGenerationRef): IGraphSnapshot {
  return { manifest, nodes: graph.nodes, edges: graph.edges, files: graph.files, generation: ref };
}

interface IBuiltOutcome {
  state: GraphIndexState;
  extra: Partial<IGraphRefreshResult>;
}

/** Take the lock, then run `body`. */
function locked(
  store: GraphStore,
  req: IGraphRefreshRequest,
  t0: number,
  body: (base: IGenerationRef | undefined) => IBuiltOutcome,
  result: (state: GraphIndexState, extra?: Partial<IGraphRefreshResult>) => IGraphRefreshResult,
): IGraphRefreshResult {
  // No lock file is created through a symbolic link either.
  store.generations.assertSafeLayout();
  const acq = acquireWriterLock(store.storeDir, req.command, req.deadline ?? t0 + (req.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS));
  if (acq.outcome !== LockAcquireOutcome.Acquired) {
    return result(GraphIndexState.LockTimeout, { reason: lockHeldReason(store, acq) });
  }
  try {
    const built = body(undefined);
    return result(built.state, built.extra);
  } catch (err) {
    if (isGraphDeadlineExceeded(err)) return result(GraphIndexState.RefreshTimedOut, { reason: err.phase });
    throw err;
  } finally {
    acq.lock!.release();
    removeLockLeftovers(store.storeDir);
  }
}

function fullBuild(
  store: GraphStore,
  req: IGraphRefreshRequest,
  _base: IGenerationRef | undefined,
  mark: (name: string) => void,
): IBuiltOutcome {
  return fullBuildUnderLock(store, req, mark);
}

/**
 * A full build under the held lock. It does not depend on the generation it
 * replaces, so a lost publication race is retried on the new current pointer
 * (a new, higher sequence — never a reused one).
 */
function fullBuildUnderLock(
  store: GraphStore,
  req: IGraphRefreshRequest,
  mark: (name: string) => void,
): IBuiltOutcome {
  const t0 = Date.now();
  const writer = store.generations.beginGeneration(req.command);
  let published = false;
  try {
    const graph = buildGraphInMemory(req.projectRoot, { ...(req.full ?? {}), deadline: req.deadline });
    mark('build');
    const manifest = store.writeGeneration(
      writer,
      graph.nodes.values(),
      graph.edges.values(),
      graph.files.values(),
      manifestFieldsOf(graph, req.projectRoot, Date.now() - t0),
      () => checkGraphDeadline(req.deadline, 'write'),
    );
    mark('write');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      checkGraphDeadline(req.deadline, 'publish');
      // The highest pointer by name: a malformed pointer never blocks the build
      // that replaces it.
      const pub = store.generations.publish(writer, store.generations.highestSeq());
      if (pub.outcome === PublishOutcome.Published) {
        published = true;
        mark('publish');
        if (req.deadline === undefined || req.deadline - Date.now() > PRUNE_MARGIN_MS) {
          store.generations.prune();
          mark('prune');
        }
        return {
          state: GraphIndexState.Rebuilt,
          extra: {
            generation: pub.ref,
            manifest,
            ...(req.keepSnapshot ? { snapshot: snapshotOf(graph, manifest, pub.ref!) } : {}),
          },
        };
      }
    }
    store.generations.abandon(writer);
    return { state: GraphIndexState.Stale, extra: { reason: 'superseded by other writers' } };
  } catch (err) {
    // Never undo a publication: only an unpublished build is removed.
    if (!published) store.generations.abandon(writer);
    throw err;
  }
}
