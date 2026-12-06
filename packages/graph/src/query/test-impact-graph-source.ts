import { type BigIntStats, existsSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  analyzeTestImpact,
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
import { walkGraphSources } from '../indexer/graph-walk.ts';
import type { IGenerationRef } from '../store/generation-store.ts';
import { readSourceFile } from '../store/file-fingerprint.ts';
import { GraphStore, isGraphStoreCorruptError } from '../store/graph-store.ts';
import { extractByLanguage } from '../indexer/file-contribution.ts';
import { readGraphBuildInputs } from '../indexer/graph-build.ts';
import { resolveImport } from '../indexer/resolve-imports.ts';
import { isTestPath } from '../indexer/extract-ts-file.ts';
import { detectGraphFreshness, graphFreshnessBehind, type IGraphFreshness } from '../indexer/incremental-updater.ts';
import { loadGraphApiCached } from './graph-api-cache.ts';
import { GraphQueryApi } from './query-api.ts';

const FILE_PREFIX = 'file:';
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
}

/**
 * Build the object `analyzeTestImpact` walks through: the reverse closure of the
 * pinned generation (with attribution), the previous generation on demand, the
 * graph's test tag, and the analysis context of AD-3′. One generation is
 * analyzed; nothing is loaded a second time except the previous one, and only
 * when a deleted input needs it.
 */
export function createTestImpactGraphSource(options: ICreateTestImpactGraphSourceOptions): ITestImpactGraphSource {
  const { projectRoot, api, index } = options;
  const ref: IGenerationRef | undefined = api.snapshot().generation;
  let unresolvedIndex: IUnresolvedEntry[] | undefined;
  let previousWalk: ITestImpactWalk | undefined | null;
  let resolver: ReturnType<typeof readGraphBuildInputs> | undefined;

  const current = walkOver(api);

  const unresolvedEntries = (): IUnresolvedEntry[] => {
    if (unresolvedIndex) return unresolvedIndex;
    const out: IUnresolvedEntry[] = [];
    for (const e of api.snapshot().edges.values()) {
      if (e.kind !== EdgeKind.ImportsFile || !e.to.startsWith('unresolved:') || !e.from.startsWith(FILE_PREFIX)) continue;
      const spec = typeof e.data?.['specifier'] === 'string' ? (e.data['specifier'] as string) : e.to.slice('unresolved:'.length);
      out.push({ importer: e.from.slice(FILE_PREFIX.length), specifier: spec });
    }
    unresolvedIndex = out;
    return out;
  };

  const importsOf = (rel: string): readonly string[] => {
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
      return [];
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
    isTestFile(path) {
      const node = api.findFile(path);
      return node ? (node.tags ?? []).includes('test') : isTestPath(path);
    },
    previous() {
      if (previousWalk !== undefined) return previousWalk ?? undefined;
      previousWalk = null;
      if (!ref) return undefined;
      try {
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
      for (const u of unresolvedEntries()) {
        if (specifierMayName(u, path, stem)) out.push(u);
      }
      return out.sort((a, b) => (a.importer < b.importer ? -1 : a.importer > b.importer ? 1 : a.specifier < b.specifier ? -1 : 1));
    },
    observe(inputs) {
      return observation(projectRoot, options.baseline, api.snapshot().files, inputs, importsOf);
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

function observation(
  projectRoot: string,
  baseline: IGraphFreshness | undefined,
  fingerprints: ReadonlyMap<string, IFileFingerprint>,
  inputs: readonly string[],
  importsOf: (rel: string) => readonly string[],
): ITestImpactObservation {
  const startMs = Date.now();
  // The configuration inputs known before the walk: the tsconfig file, the root
  // `package.json`, and every `project.json` / `package.json` above an input.
  const watched = new Set<string>([...TSCONFIG_FILES, 'package.json', 'project.json']);
  for (const p of inputs) for (const f of configFilesAbove(nodePath.posix.dirname(p))) watched.add(f);
  const first = new Map<string, string>();
  for (const f of watched) first.set(f, signatureOf(nodePath.join(projectRoot, f)));
  // The first observation of the source files is the generation's fingerprints;
  // a file the read found behind the tree (stale index) is stat'ed now instead.
  const firstSource = new Map<string, string>();
  for (const rel of [...(baseline?.modified ?? []), ...(baseline?.added ?? []), ...(baseline?.deleted ?? [])]) {
    firstSource.set(rel, signatureOf(nodePath.join(projectRoot, rel)));
  }

  return {
    finish(scope): ITestImpactObservationResult {
      const configuration = new Set<string>();
      for (const [f, sig] of first) if (signatureOf(nodePath.join(projectRoot, f)) !== sig) configuration.add(f);
      // Configuration above files first reached during the walk has no first
      // observation: it counts as changed when it was written after the analysis began.
      const above = new Set<string>();
      for (const d of scope.projectDirs) for (const f of configFilesAbove(d)) if (!first.has(f)) above.add(f);
      for (const f of above) if (writtenAfter(nodePath.join(projectRoot, f), startMs)) configuration.add(f);

      // The second observation: a stat-only walk over the files the freshness
      // walk lists. No file is read or hashed here; a changed stat is a change.
      const changes: Array<{ path: string; state: 'added' | 'modified' | 'deleted'; imports?: readonly string[] }> = [];
      const seen = new Set<string>();
      walkGraphSources(projectRoot, {}, (_abs, rel, st) => {
        seen.add(rel);
        const sig = statSignature(st);
        const was = firstSource.get(rel) ?? sigOfFingerprint(fingerprints.get(rel));
        if (was === undefined) changes.push({ path: rel, state: 'added' });
        else if (was !== sig) changes.push({ path: rel, state: 'modified' });
      });
      for (const rel of firstSource.keys()) if (!seen.has(rel) && firstSource.get(rel) !== 'absent') changes.push({ path: rel, state: 'deleted' });
      for (const rel of fingerprints.keys()) if (!seen.has(rel) && !firstSource.has(rel)) changes.push({ path: rel, state: 'deleted' });
      // A changed file has its imports resolved with the graph's own resolver (read once, only for what changed).
      for (const c of changes) {
        if (c.state === 'deleted') continue;
        (c as { imports?: readonly string[] }).imports = importsOf(c.path);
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
    return st.mtimeMs > ms || st.ctimeMs > ms;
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
export function openTestImpactGraphReadOnly(projectRoot: string): OpenedTestImpactGraph {
  const store = new GraphStore(projectRoot);
  let api: GraphQueryApi | null;
  try {
    if (!store.exists()) return { kind: 'unusable', index: { state: 'missing', behind: 0, lastIndexedAt: null, reason: 'no code-graph index' } };
    api = loadGraphApiCached(projectRoot);
  } catch (err) {
    if (isGraphStoreCorruptError(err)) {
      return { kind: 'unusable', index: { state: 'corrupt', behind: 0, lastIndexedAt: null, reason: (err as Error).message } };
    }
    throw err;
  }
  if (!api) return { kind: 'unusable', index: { state: 'missing', behind: 0, lastIndexedAt: null, reason: 'no code-graph index' } };
  const ref = api.snapshot().generation;
  const f = detectGraphFreshness(projectRoot, ref ? { generation: ref } : {});
  const behind = f.hasIndex ? graphFreshnessBehind(f) : 0;
  const state = f.hasIndex && behind === 0 ? 'current' : 'stale';
  const index: ITestImpactIndex = {
    state,
    behind,
    lastIndexedAt: api.snapshot().manifest.lastIndexedAt ?? null,
    ...(state === 'stale' ? { reason: f.unreadable ?? 'read-only: the index was not refreshed' } : {}),
  };
  return { kind: 'source', source: createTestImpactGraphSource({ projectRoot, api, index, ...(state === 'stale' ? { baseline: f } : {}) }) };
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
