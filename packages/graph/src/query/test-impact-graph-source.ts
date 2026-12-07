import { type BigIntStats, existsSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  analyzeTestImpact,
  buildTestImpactSelection,
  type ISharkcraftInspection,
  type ITestImpact,
  type ITestImpactInput,
  type ITestImpactClosure,
  type ITestImpactGraphSource,
  type ITestImpactIndex,
  type ITestImpactObservation,
  type ITestImpactObservationResult,
  type ITestImpactWalk,
} from '@shrkcrft/inspector';
import { EdgeKind } from '../schema/edge-kind.ts';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';
import { isGraphDeadlineExceeded } from '../indexer/graph-deadline.ts';
import { walkGraphSources } from '../indexer/graph-walk.ts';
import type { IGenerationRef } from '../store/generation-store.ts';
import { fingerprintFile, isFingerprintStatTrusted, readSourceFile, sha1OfFile } from '../store/file-fingerprint.ts';
import { GraphStore, isGraphStoreCorruptError } from '../store/graph-store.ts';
import { extractByLanguage } from '../indexer/file-contribution.ts';
import { readGraphBuildInputs } from '../indexer/graph-build.ts';
import { resolveImport } from '../indexer/resolve-imports.ts';
import { isTestPath } from '../indexer/extract-ts-file.ts';
import { detectGraphFreshness, graphFreshnessBehind, type IGraphFreshness } from '../indexer/incremental-updater.ts';
import { loadGraphApiCached } from './graph-api-cache.ts';
import { GraphQueryApi } from './query-api.ts';

const FILE_PREFIX = 'file:';
/** The T1 read budget, the default deadline of a caller that does not refresh. */
const DEFAULT_READ_BUDGET_MS = 10_000;
const CONFIG_FILES: readonly string[] = ['project.json', 'package.json'];
const TSCONFIG_FILES: readonly string[] = ['tsconfig.base.json', 'tsconfig.json'];

export interface ICreateTestImpactGraphSourceOptions {
  projectRoot: string;
  /** The query API over the ONE generation the read verified. */
  api: GraphQueryApi;
  index: ITestImpactIndex;
  /**
   * The freshness walk's observation of that generation (the first observation,
   * O1). Absent when the index was current or refreshed: nothing was behind.
   */
  baseline?: IGraphFreshness;
  /** Absolute epoch ms; the second observation and the previous generation's load stop here (NOT VERIFIED). */
  deadline?: number;
}

/**
 * Build the object `analyzeTestImpact` walks through: the reverse closure of the
 * pinned generation (with attribution), the previous generation on demand, the
 * graph's test tag, and the analysis context of AD-3′. One generation is
 * analyzed; nothing is loaded a second time except the previous one, and only
 * when a deleted input needs it.
 */
export function createTestImpactGraphSource(options: ICreateTestImpactGraphSourceOptions): ITestImpactGraphSource {
  const { projectRoot, api } = options;
  const ref: IGenerationRef | undefined = api.snapshot().generation;
  // A snapshot that names no generation cannot be tied to one: not current.
  const index: ITestImpactIndex =
    ref === undefined && (options.index.state === 'current' || options.index.state === 'refreshed')
      ? { ...options.index, state: 'stale', reason: 'the snapshot names no generation' }
      : options.index;
  // The root configuration inputs, fingerprinted as early as this source exists.
  const rootConfig = captureConfig(projectRoot, [...TSCONFIG_FILES, 'package.json', 'project.json']);
  let unresolvedIndex: Map<string, IUnresolvedEntry[]> | undefined;
  let previousWalk: ITestImpactWalk | undefined | null;
  let resolver: ReturnType<typeof readGraphBuildInputs> | undefined;

  const current = walkOver(api);

  /** The unresolved imports, by the last segment of the specifier (so a lookup is not a scan of every edge). */
  const unresolvedEntries = (): Map<string, IUnresolvedEntry[]> => {
    if (unresolvedIndex) return unresolvedIndex;
    const out = new Map<string, IUnresolvedEntry[]>();
    const put = (key: string, u: IUnresolvedEntry): void => {
      const list = out.get(key);
      if (list) list.push(u);
      else out.set(key, [u]);
    };
    for (const e of api.snapshot().edges.values()) {
      if (e.kind !== EdgeKind.ImportsFile || !e.to.startsWith('unresolved:') || !e.from.startsWith(FILE_PREFIX)) continue;
      const spec = typeof e.data?.['specifier'] === 'string' ? (e.data['specifier'] as string) : e.to.slice('unresolved:'.length);
      const u = { importer: e.from.slice(FILE_PREFIX.length), specifier: spec };
      const segs = spec.replace(/\/+$/, '').split('/').map((x) => x.replace(/\.(?:[cm]?[jt]sx?)$/, ''));
      const last = segs[segs.length - 1] ?? '';
      put(last, u);
      if (last === 'index' && segs.length > 1) put(segs[segs.length - 2] ?? '', u);
    }
    unresolvedIndex = out;
    return out;
  };

  /** The files `rel`'s imports resolve to now; undefined when they cannot be read (the caller fails closed). */
  const importsOf = (rel: string): readonly string[] | undefined => {
    try {
      const abs = nodePath.join(projectRoot, rel);
      const read = readSourceFile(abs, projectRoot);
      const extracted = extractByLanguage(read.fingerprint, abs, read.text);
      resolver ??= readGraphBuildInputs(projectRoot);
      const out = new Set<string>();
      for (const raw of extracted.rawImportSpecifiers) {
        const r = resolveImport(raw.specifier, abs, resolver.resolverCtx);
        if (r.targetPath) out.add(r.targetPath);
      }
      return [...out].sort();
    } catch {
      return undefined;
    }
  };

  return {
    index,
    analysis: {
      edgeKinds: [EdgeKind.ImportsFile],
      followsTypeOnly: true,
      followsDynamic: true,
      blindTo: [
        'runtime wiring: dependency injection, registries, plugin discovery',
        'configuration, data and generated files',
        'files the graph does not index',
        'dynamic imports whose specifier is not a string literal',
      ],
    },
    hasFile: current.hasFile,
    closure: current.closure,
    projectRoot,
    generation: ref?.id,
    forwardClosure(roots) {
      const nodes = roots.map((p) => api.findFile(p)).filter((n): n is NonNullable<typeof n> => n !== undefined);
      const reached = new Set<string>();
      for (const id of api.forwardClosure(nodes).reached.keys()) {
        if (id.startsWith(FILE_PREFIX)) reached.add(id.slice(FILE_PREFIX.length));
      }
      return reached;
    },
    fingerprintSha1: (path) => api.snapshot().files.get(path)?.sha1,
    fileSha1: (path) => sha1OfFile(nodePath.join(projectRoot, path)),
    resolverConfigFiles: () => TSCONFIG_FILES.filter((f) => existsSync(nodePath.join(projectRoot, f))),
    isTestFile(path) {
      const node = api.findFile(path);
      return node ? (node.tags ?? []).includes('test') : isTestPath(path);
    },
    previous() {
      if (previousWalk !== undefined) return previousWalk ?? undefined;
      previousWalk = null;
      if (!ref) return undefined;
      try {
        if (options.deadline !== undefined && Date.now() > options.deadline) return undefined;
        const store = new GraphStore(projectRoot);
        const prev = store.generations.previous(ref);
        if (prev) previousWalk = walkOver(new GraphQueryApi(store.loadGeneration(prev)));
      } catch {
        // A pruned or unreadable previous generation is no history.
        previousWalk = null;
      }
      return previousWalk ?? undefined;
    },
    unresolvedImportsNaming(path) {
      const stem = stemOf(path);
      const out: Array<{ importer: string; specifier: string }> = [];
      const seen = new Set<IUnresolvedEntry>();
      for (const u of unresolvedEntries().get(stem) ?? []) {
        if (!seen.has(u) && specifierMayName(u, path, stem)) out.push(u);
        seen.add(u);
      }
      return out.sort((a, b) => (a.importer < b.importer ? -1 : a.importer > b.importer ? 1 : a.specifier < b.specifier ? -1 : 1));
    },
    observe(inputs) {
      return observation(projectRoot, options.baseline, api.snapshot().files, inputs, importsOf, rootConfig, options.deadline, (p) => api.importersOf(FILE_PREFIX + p).length, indexedAtOf(api.snapshot().manifest.lastIndexedAt));
    },
  };
}

interface IUnresolvedEntry {
  importer: string;
  specifier: string;
}

function walkOver(api: GraphQueryApi): ITestImpactWalk {
  return {
    hasFile: (p) => api.findFile(p) !== undefined,
    closure(roots, opts): ITestImpactClosure {
      const nodes = roots.map((p) => api.findFile(p)).filter((n): n is NonNullable<typeof n> => n !== undefined);
      const c = api.reverseClosure(nodes, { ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}), attribution: true });
      const reached = new Map<string, { distance: number; via: string; viaCount: number }>();
      for (const [id, e] of c.reached) {
        if (!id.startsWith(FILE_PREFIX)) continue;
        reached.set(id.slice(FILE_PREFIX.length), {
          distance: e.distance,
          via: (e.via ?? id).replace(/^file:/, ''),
          viaCount: e.viaCount ?? 1,
        });
      }
      return { reached, depthLimited: c.depthLimited };
    },
  };
}

/** `a/b/foo.ts` → `foo`; `a/b/index.ts` → `b`. */
function stemOf(path: string): string {
  const base = nodePath.posix.basename(path, nodePath.posix.extname(path));
  return base === 'index' ? nodePath.posix.basename(nodePath.posix.dirname(path)) : base;
}

function specifierMayName(u: IUnresolvedEntry, path: string, stem: string): boolean {
  const spec = u.specifier.replace(/\/+$/, '');
  if (spec.startsWith('.')) {
    // A relative specifier names exactly one base: compare it with the input's.
    const base = nodePath.posix.join(nodePath.posix.dirname(u.importer), spec).replace(/\.(?:[cm]?[jt]sx?)$/, '');
    const inputBase = path.replace(/\.(?:[cm]?[jt]sx?)$/, '');
    return base === inputBase || base === nodePath.posix.dirname(path);
  }
  // A specifier through an alias or a package: only its last segment can be compared.
  const last = spec.split('/').pop()?.replace(/\.(?:[cm]?[jt]sx?)$/, '') ?? '';
  return last === stem;
}

type ConfigFirst = Map<string, IFileFingerprint | 'absent'>;

/** The first observation of configuration files, by WP1's fingerprint (stat, content hash). */
function captureConfig(projectRoot: string, files: Iterable<string>): { at: number; first: ConfigFirst } {
  const first: ConfigFirst = new Map();
  for (const f of files) {
    try {
      first.set(f, fingerprintFile(nodePath.join(projectRoot, f), projectRoot));
    } catch {
      first.set(f, 'absent');
    }
  }
  return { at: Date.now(), first };
}

/**
 * Did a configuration file change since its first observation? The same rule as
 * the freshness walk (`isFingerprintStatTrusted`, then the content hash on
 * doubt); a file absent then and present now is a change.
 */
function configChangedSince(projectRoot: string, f: string, first: IFileFingerprint | 'absent', at: number): boolean {
  const abs = nodePath.join(projectRoot, f);
  let st: BigIntStats;
  try {
    st = statSync(abs, { bigint: true });
  } catch {
    return first !== 'absent';
  }
  if (first === 'absent') return true;
  if (isFingerprintStatTrusted(st, first, at)) return false;
  return sha1OfFile(abs) !== first.sha1;
}

function observation(
  projectRoot: string,
  baseline: IGraphFreshness | undefined,
  fingerprints: ReadonlyMap<string, IFileFingerprint>,
  inputs: readonly string[],
  importsOf: (rel: string) => readonly string[] | undefined,
  rootConfig: { at: number; first: ConfigFirst },
  deadline: number | undefined,
  importerCount: (rel: string) => number,
  indexedAtMs: number | undefined,
): ITestImpactObservation {
  const startMs = Date.now();
  // The configuration known before the walk: the root files (observed when the
  // source was built) and every `project.json` / `package.json` above an input.
  const above0 = new Set<string>();
  for (const p of inputs) for (const f of configFilesAbove(nodePath.posix.dirname(p))) if (!rootConfig.first.has(f)) above0.add(f);
  const own = captureConfig(projectRoot, above0);
  const firstConfig: Array<[string, IFileFingerprint | 'absent', number]> = [
    ...[...rootConfig.first].map(([f, fp]) => [f, fp, rootConfig.at] as [string, IFileFingerprint | 'absent', number]),
    ...[...own.first].map(([f, fp]) => [f, fp, own.at] as [string, IFileFingerprint | 'absent', number]),
  ];
  const firstKnown = new Set(firstConfig.map(([f]) => f));
  // The first observation of the source files is the generation's fingerprints;
  // a file the read found behind the tree (stale index) is stat'ed now instead.
  const firstSource = new Map<string, string>();
  for (const rel of [...(baseline?.modified ?? []), ...(baseline?.added ?? []), ...(baseline?.deleted ?? [])]) {
    firstSource.set(rel, signatureOf(nodePath.join(projectRoot, rel)));
  }

  return {
    finish(scope): ITestImpactObservationResult {
      const configuration = new Set<string>();
      for (const [f, fp, at] of firstConfig) if (configChangedSince(projectRoot, f, fp, at)) configuration.add(f);
      // Configuration above files first reached during the walk has no first
      // observation: it counts as changed when it was written after the analysis began.
      const above = new Set<string>();
      for (const d of scope.projectDirs) for (const f of configFilesAbove(d)) if (!firstKnown.has(f)) above.add(f);
      for (const f of above) if (writtenAfter(nodePath.join(projectRoot, f), startMs)) configuration.add(f);

      // The second observation: a stat-only walk over the files the freshness
      // walk lists. No source file is read or hashed here; a changed stat is a change.
      const changes: Array<{ path: string; state: 'added' | 'modified' | 'deleted'; imports?: readonly string[]; importers?: number }> = [];
      const seen = new Set<string>();
      try {
        walkGraphSources(projectRoot, { deadline }, (_abs, rel, st) => {
          seen.add(rel);
          const sig = statSignature(st);
          const known = firstSource.get(rel);
          const fp = fingerprints.get(rel);
          const was = known ?? sigOfFingerprint(fp);
          // WP1's trust rule, racy window included: a file written within the clock tick of the index
          // is hashed even when its stat matches.
          if (known === undefined && fp !== undefined && !isFingerprintStatTrusted(st, fp, indexedAtMs)) {
            if (sha1OfFile(_abs) !== fp.sha1) changes.push({ path: rel, state: 'modified' });
          } else if (was === undefined) changes.push({ path: rel, state: 'added' });
          else if (was !== sig) {
            // A file whose stat differs from the generation's fingerprint but not from what the read saw
            // (a touch, a checkout that rewrote equal bytes) is the freshness walk's `touched`: the
            // content hash, WP1's rule on doubt, tells it from a change. Only such a file is hashed.
            if (known === undefined && fp !== undefined && sha1OfFile(_abs) === fp.sha1) return;
            changes.push({ path: rel, state: 'modified' });
          }
        });
      } catch (err) {
        if (!isGraphDeadlineExceeded(err)) throw err;
        return { configuration: [...configuration].sort(), changes: [], timedOut: true };
      }
      for (const rel of firstSource.keys()) if (!seen.has(rel) && firstSource.get(rel) !== 'absent') changes.push({ path: rel, state: 'deleted' });
      for (const rel of fingerprints.keys()) if (!seen.has(rel) && !firstSource.has(rel)) changes.push({ path: rel, state: 'deleted' });
      // A changed file has its imports resolved with the graph's own resolver
      // (read once, only for what changed); a file that cannot be read has none.
      for (const c of changes) {
        if (deadline !== undefined && Date.now() > deadline) return { configuration: [...configuration].sort(), changes, timedOut: true };
        if (c.state === 'deleted') c.importers = importerCount(c.path);
        else {
          const imports = importsOf(c.path);
          if (imports !== undefined) c.imports = imports;
        }
      }
      changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { configuration: [...configuration].sort(), changes };
    },
  };
}

/** `project.json` and `package.json` in `dir` and every ancestor up to the project root (POSIX, project-relative). */
function configFilesAbove(dir: string): string[] {
  const out: string[] = [];
  let d = dir;
  while (d !== '.' && d !== '' && d !== '/') {
    for (const f of CONFIG_FILES) out.push(`${d}/${f}`);
    d = nodePath.posix.dirname(d);
  }
  return out;
}

function indexedAtOf(iso: string | undefined): number | undefined {
  const ms = iso === undefined ? NaN : Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function statSignature(st: BigIntStats): string {
  return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
}

function sigOfFingerprint(fp: IFileFingerprint | undefined): string | undefined {
  return fp ? `${fp.mtimeNs}:${fp.ctimeNs}:${fp.sizeBytes}:${fp.ino}` : undefined;
}

function signatureOf(abs: string): string {
  try {
    const st = statSync(abs, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch {
    return 'absent';
  }
}

function writtenAfter(abs: string, ms: number): boolean {
  if (!existsSync(abs)) return false;
  try {
    const st = statSync(abs);
    return st.mtimeMs >= ms || st.ctimeMs >= ms;
  } catch {
    return false;
  }
}

export type OpenedTestImpactGraph =
  | { kind: 'source'; source: ITestImpactGraphSource }
  | { kind: 'unusable'; index: ITestImpactIndex };

/**
 * The read-only way to a graph source (the MCP server, and any caller that must
 * not refresh): the cached generation, measured against the working tree. A
 * tree that is behind gives `stale`; nothing is written and nothing is spawned.
 */
export function openTestImpactGraphReadOnly(projectRoot: string, budgetMs = DEFAULT_READ_BUDGET_MS): OpenedTestImpactGraph {
  const deadline = Date.now() + budgetMs;
  const store = new GraphStore(projectRoot);
  let api: GraphQueryApi | null;
  try {
    if (!store.exists()) return { kind: 'unusable', index: { state: 'missing', behind: 0, lastIndexedAt: null, reason: 'no code-graph index' } };
    api = loadGraphApiCached(projectRoot);
  } catch (err) {
    // A store this build cannot read (corrupt, another schema) is a state, never a throw.
    return { kind: 'unusable', index: { state: 'corrupt', behind: 0, lastIndexedAt: null, reason: (err as Error).message } };
  }
  if (!api) return { kind: 'unusable', index: { state: 'missing', behind: 0, lastIndexedAt: null, reason: 'no code-graph index' } };
  const ref = api.snapshot().generation;
  let f: IGraphFreshness;
  try {
    f = detectGraphFreshness(projectRoot, { ...(ref ? { generation: ref } : {}), deadline });
  } catch (err) {
    if (!isGraphDeadlineExceeded(err)) throw err;
    return { kind: 'unusable', index: { state: 'refresh-timed-out', behind: 0, lastIndexedAt: null, reason: 'the freshness check did not finish before the deadline' } };
  }
  const behind = f.hasIndex ? graphFreshnessBehind(f) : 0;
  const state = f.hasIndex && behind === 0 ? 'current' : 'stale';
  const index: ITestImpactIndex = {
    state,
    behind,
    lastIndexedAt: api.snapshot().manifest.lastIndexedAt ?? null,
    ...(state === 'stale' ? { reason: f.unreadable ?? 'read-only: the index was not refreshed' } : {}),
  };
  return { kind: 'source', source: createTestImpactGraphSource({ projectRoot, api, index, deadline, ...(state === 'stale' ? { baseline: f } : {}) }) };
}

/** What a caller that must not refresh hands to `analyzeTestImpact`: the graph source, or the state of the index it could not use. */
export function testImpactInjectionReadOnly(projectRoot: string): Pick<ITestImpactInput, 'graph' | 'index'> {
  const opened = openTestImpactGraphReadOnly(projectRoot);
  return opened.kind === 'source' ? { graph: opened.source } : { index: opened.index };
}

/** `analyzeTestImpact` over the cached generation, read-only (no refresh, no write). */
export function analyzeTestImpactReadOnly(
  inspection: ISharkcraftInspection,
  input: Omit<ITestImpactInput, 'graph' | 'index'>,
): ITestImpact {
  return analyzeTestImpact(inspection, { ...input, ...testImpactInjectionReadOnly(inspection.projectRoot) });
}

/**
 * {@link analyzeTestImpactReadOnly} with the confirmable selection: the attempt is returned as a
 * computed path, its directory is NOT created (the MCP server never writes), and the commands
 * are the ones the CLI would print for the same inputs. `workspaceRoot` is
 * `testSelectionWorkspaceRoot` of the directory the caller works in.
 */
export function analyzeTestImpactSelectionReadOnly(
  inspection: ISharkcraftInspection,
  input: Omit<ITestImpactInput, 'graph' | 'index'>,
  workspaceRoot: string,
): ITestImpact {
  const injected = testImpactInjectionReadOnly(inspection.projectRoot);
  const impact = analyzeTestImpact(inspection, { ...input, ...injected });
  return buildTestImpactSelection(impact, { inspection, graph: injected.graph, workspaceRoot });
}
