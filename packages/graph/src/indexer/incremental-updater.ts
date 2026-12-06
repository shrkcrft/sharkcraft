import { statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IVerdictCoverage } from '@shrkcrft/core';
import { isSafeGitRevision, runGitLines } from '@shrkcrft/shared';
import type { IGraphManifest } from '../schema/manifest.ts';
import type { IGenerationRef } from '../store/generation-store.ts';
import { isFingerprintStatTrusted, sha1OfFile } from '../store/file-fingerprint.ts';
import { GraphStore } from '../store/graph-store.ts';
import { checkGraphDeadline, type GraphDeadline } from './graph-deadline.ts';
import { currentTsconfigPathsDigest } from './graph-build.ts';
import { walkGraphSources } from './graph-walk.ts';
import { detectPackageEntryDivergenceDetail } from './package-entry-divergence.ts';
import type { IPackageEntryDivergence } from './package-entry-divergence-record.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from './graph-refresh.ts';

export interface IIncrementalUpdateOptions {
  projectRoot: string;
  /** Project-relative file paths (POSIX). */
  changedFiles?: readonly string[];
  /** Project-relative file paths (POSIX). */
  deletedFiles?: readonly string[];
}

export interface IIncrementalUpdateResult {
  manifest: IGraphManifest;
  durationMs: number;
  /** Files actually re-extracted (skipped == content unchanged). */
  updated: readonly string[];
  /** Files removed from the index. */
  deleted: readonly string[];
  /** Files marked as changed but whose content matched (no-op). */
  skipped: readonly string[];
}

/**
 * Apply explicit changed / deleted paths to the index (`graph index --since`,
 * tests): the incremental path of {@link refreshGraphIndex}, under the writer
 * lock, published as a new generation — or nothing written when no listed
 * file changed. Throws when there is no index or the lock cannot be taken.
 */
export function updateChanged(options: IIncrementalUpdateOptions): IIncrementalUpdateResult {
  const store = new GraphStore(options.projectRoot);
  if (!store.exists()) {
    throw new Error(`code-graph store missing under ${store.storeDir}. Run 'shrk graph index' first.`);
  }
  const r = refreshGraphIndex({
    projectRoot: options.projectRoot,
    mode: GraphRefreshMode.Changed,
    command: 'graph index --changed (explicit paths)',
    explicit: { changed: options.changedFiles ?? [], deleted: options.deletedFiles ?? [] },
  });
  if (r.state !== GraphIndexState.Refreshed && r.state !== GraphIndexState.Current && r.state !== GraphIndexState.Rebuilt) {
    throw new Error(`code-graph update did not complete (${r.state}${r.reason ? `: ${r.reason}` : ''}).`);
  }
  const manifest = r.manifest ?? (r.generation ? store.readManifest(r.generation) : undefined);
  if (!manifest) throw new Error('code-graph update produced no manifest.');
  return { manifest, durationMs: r.durationMs, updated: r.updated, deleted: r.deleted, skipped: r.skipped };
}

export interface IGraphFreshness {
  hasIndex: boolean;
  lastIndexedAt?: string;
  /** Indexed files whose on-disk content changed since the index was built. */
  modified: readonly string[];
  /** Source files on disk that are not in the index yet. */
  added: readonly string[];
  /** Indexed files that no longer exist on disk. */
  deleted: readonly string[];
  /**
   * Workspace packages whose indexed record diverged from the working tree: a
   * package added, removed or moved, or one whose package.json entry now
   * resolves to a different file. Package entries are an index INPUT (the
   * public-surface roots, bare-import targets) that no source-file fingerprint
   * covers, so a package.json-only edit is caught here and nowhere else.
   * Remedy: a full `shrk graph index` (an incremental update does not
   * re-resolve the imports of unchanged files).
   */
  packagesChanged: readonly string[];
  /**
   * What diverged for each of {@link packagesChanged} (same packages, same
   * order) — `detectPackageEntryDivergenceDetail`, the one derivation. Lets a
   * consumer tell a divergence its own input explains (the orphan check: the
   * indexed entry FILE was deleted) from one that leaves the index stale.
   */
  packageDivergences?: readonly IPackageEntryDivergence[];
  /** How many source files the stored index holds (set whenever `hasIndex`). */
  indexedFiles?: number;
  /**
   * Graph configuration the stored index was built with that changed since:
   * today the tsconfig path aliases (`tsconfig path aliases`). Every import
   * may resolve differently, so the remedy is a full `shrk graph index`.
   */
  configChanged?: readonly string[];
  /**
   * Files whose stat changed but whose content did not (a touch, a checkout
   * that rewrote equal bytes). Not behind: the next published generation
   * renews their fingerprints so they are not hashed again.
   */
  touched?: readonly string[];
  /** The generation this freshness was measured against. */
  generation?: IGenerationRef;
  /** That generation's `meta.json` (the doctor reads the manifest through it). */
  manifestPath?: string;
  /** Why the stored index could not be measured (`hasIndex: false` with a store present). */
  unreadable?: string;
  /**
   * Asset files a relative import names (`./x.json`) that appeared or
   * disappeared since the index: such an import changes between `asset:` and
   * `unresolved:`. Behind; an incremental refresh re-checks them.
   */
  assetsChanged?: readonly string[];
}

/**
 * How far an index is behind the working tree — changed source files plus
 * diverged workspace packages. `0` is current. Every "is the index fresh?"
 * surface reads this, so none can call an index fresh that another calls stale.
 */
export function graphFreshnessBehind(f: IGraphFreshness): number {
  return (
    f.modified.length +
    f.added.length +
    f.deleted.length +
    f.packagesChanged.length +
    (f.configChanged?.length ?? 0) +
    (f.assetsChanged?.length ?? 0)
  );
}

/**
 * The command that brings a behind index current: a full `shrk graph index`
 * when a workspace package entry diverged (an incremental update does not
 * re-resolve unchanged files' imports of it), else `--changed`.
 */
export function graphFreshnessRemedy(f: IGraphFreshness): string {
  return !f.hasIndex || f.packagesChanged.length > 0 || (f.configChanged?.length ?? 0) > 0
    ? 'shrk graph index'
    : 'shrk graph index --changed';
}

/**
 * THE coverage of a verdict DERIVED from the persisted code-graph index: the
 * files it indexed of the files it would index now, each changed path named.
 * `undefined` when the index is current. A clean answer over an index behind
 * the working tree ("no cycles ✓", "Code-graph index is fresh") is derived from
 * a stale input — CLAUDE.md's loud-skip rule makes it NOT VERIFIED, never a
 * pass. `graph cycles` and the quality gates settle on this one record, so no
 * surface can call an index fresh that `graph status` calls stale.
 */
export function graphFreshnessCoverage(f: IGraphFreshness, subject?: string): IVerdictCoverage | undefined {
  const behind = graphFreshnessBehind(f);
  if (f.hasIndex && behind === 0) return undefined;
  const who = subject !== undefined ? { subject } : {};
  if (!f.hasIndex) {
    return {
      unit: 'index freshness checks',
      expected: 1,
      examined: 0,
      reason: `the index could not be measured against the working tree — run \`${graphFreshnessRemedy(f)}\``,
      ...who,
    };
  }
  const indexed = f.indexedFiles ?? 0;
  const changed = [
    ...f.modified,
    ...f.added,
    ...f.deleted,
    ...f.packagesChanged.map((p) => `package ${p}`),
    ...(f.configChanged ?? []).map((c) => `configuration: ${c}`),
    ...(f.assetsChanged ?? []).map((a) => `asset ${a}`),
  ];
  return {
    unit: 'files',
    expected: indexed + behind,
    examined: indexed,
    unexamined: changed.slice(0, 20),
    unexaminedTotal: behind,
    reason: `changed since the index was built — run \`${graphFreshnessRemedy(f)}\``,
    ...who,
  };
}

/**
 * Walk the project and categorise every source file against one stored
 * generation: `modified` (content changed), `added` (not indexed), `deleted`
 * (indexed, gone). Reads only that generation's `files.json`, manifest and
 * package nodes — never the whole graph. A file is trusted unchanged only when
 * its modification time, change time, size and inode all match the stored
 * fingerprint; otherwise its content hash decides (`touched` when equal).
 *
 * `generation` pins what is measured (default: the current one), so a caller
 * that analyses a generation measures that same generation. The graph's
 * configuration (tsconfig path aliases, workspace package entries) is compared
 * by what the resolver reads, not by file bytes. Outputs are sorted.
 */
export function detectGraphFreshness(
  projectRoot: string,
  options: { generation?: IGenerationRef; deadline?: GraphDeadline; configOnly?: boolean } = {},
): IGraphFreshness {
  const none = (unreadable?: string): IGraphFreshness => ({
    hasIndex: false,
    modified: [],
    added: [],
    deleted: [],
    packagesChanged: [],
    ...(unreadable !== undefined ? { unreadable } : {}),
  });
  const store = new GraphStore(projectRoot);
  let ref = options.generation;
  if (ref === undefined) {
    try {
      ref = store.current();
    } catch (err) {
      return none((err as Error).message);
    }
  }
  if (ref === undefined) return none();
  // A store whose parts are missing or malformed cannot yield a divergence
  // measurement; "could not measure" is `hasIndex: false`, which callers
  // already treat as not verified rather than as a pass.
  let manifest: IGraphManifest;
  let fingerprints: ReturnType<GraphStore['readFingerprints']>;
  let packageNodes: ReturnType<GraphStore['readPackageNodes']>;
  try {
    manifest = store.readManifest(ref);
    fingerprints = store.readFingerprints(ref);
    packageNodes = store.readPackageNodes(ref);
  } catch (err) {
    return none((err as Error).message);
  }
  const seen = new Set<string>();
  const modified: string[] = [];
  const added: string[] = [];
  const touched: string[] = [];
  const deleted: string[] = [];
  const indexedAtMs = Date.parse(manifest.lastIndexedAt);
  // `configOnly`: the configuration inputs alone (an explicit-paths refresh
  // still must not stamp a configuration it did not apply).
  if (!options.configOnly) {
    walkGraphSources(projectRoot, { deadline: options.deadline }, (abs, rel, st) => {
      seen.add(rel);
      const old = fingerprints.get(rel);
      if (!old) {
        added.push(rel);
        return;
      }
      if (isFingerprintStatTrusted(st, old, Number.isFinite(indexedAtMs) ? indexedAtMs : undefined)) return;
      const sha1 = sha1OfFile(abs);
      if (sha1 === old.sha1) touched.push(rel);
      else modified.push(rel);
    });
    checkGraphDeadline(options.deadline, 'freshness walk');
    for (const path of fingerprints.keys()) if (!seen.has(path)) deleted.push(path);
  }
  const assetsChanged: string[] = [];
  for (const [path, existed] of Object.entries(manifest.assetProbes ?? {})) {
    // Only project-relative paths inside the project are probed.
    if (nodePath.isAbsolute(path) || path.split('/').includes('..')) continue;
    if (isRegularFileAt(nodePath.join(projectRoot, path)) !== existed) assetsChanged.push(path);
  }
  const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  modified.sort(byCode);
  added.sort(byCode);
  deleted.sort(byCode);
  touched.sort(byCode);
  const packageDivergences = detectPackageEntryDivergenceDetail(projectRoot, packageNodes);
  const configChanged =
    manifest.tsconfigPathsDigest === currentTsconfigPathsDigest(projectRoot) ? [] : ['tsconfig path aliases'];
  return {
    hasIndex: true,
    lastIndexedAt: manifest.lastIndexedAt,
    modified,
    added,
    deleted,
    packagesChanged: packageDivergences.map((d) => d.name),
    packageDivergences,
    indexedFiles: fingerprints.size,
    configChanged,
    touched,
    assetsChanged,
    generation: ref,
    manifestPath: nodePath.join(ref.dir, 'meta.json'),
  };
}

function isRegularFileAt(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Back-compat adapter for `shrk graph index --changed`: `changed` is the
 * union of modified + added (both need re-extraction); `deleted` unchanged.
 */
export function detectChangedAndDeleted(projectRoot: string): {
  changed: readonly string[];
  deleted: readonly string[];
} {
  const f = detectGraphFreshness(projectRoot);
  return {
    changed: [...f.modified, ...f.added].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    deleted: f.deleted,
  };
}

/**
 * Get the list of files changed since a git ref (e.g. `main`, `HEAD~5`,
 * a tag). Returns project-relative POSIX paths. Errors → empty list.
 */
export function changedFilesSince(projectRoot: string, ref: string): readonly string[] {
  // Shell-free + high-maxBuffer: a large changeset no longer ENOBUFS-crashes
  // the incremental graph update. Failure → [] (caller falls back to a full scan).
  // A ref that git would read as an option (`--output=<file>`) is refused.
  if (!isSafeGitRevision(ref)) return [];
  return runGitLines(projectRoot, ['diff', '--name-only', ref]).lines;
}
