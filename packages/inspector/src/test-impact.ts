import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IVerdictCoverage } from '@shrkcrft/core';
import { resolveOwningProject } from '@shrkcrft/workspace';
import { buildWorkspaceCommand } from './build-workspace-command.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';
import type {
  ITestImpactClosureEntry,
  ITestImpactGraphSource,
  ITestImpactIndex,
} from './test-impact-graph-source.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';

export const TEST_IMPACT_SCHEMA = 'sharkcraft.test-impact/v2';

export type TestImpactInputState = 'modified' | 'added' | 'deleted';
export type TestImpactMethod = 'import-graph' | 'file-name';
export type TestImpactCompletenessStatus = 'complete' | 'partial' | 'none';
export type TestImpactReasonKind = 'changed' | 'sibling' | 'imports-changed';

export type TestImpactCompletenessCode =
  | 'depth-limit'
  | 'unresolved-input'
  | 'input-not-in-graph'
  | 'deleted-file-history-unavailable'
  | 'changed-during-analysis'
  | 'method-file-name'
  | 'index-not-current'
  | 'graph-inputs-changed'
  | 'unclassified-test-candidates'
  | 'no-inputs'
  | 'input-outside-workspace'
  | 'analysis-timed-out';

export interface ITestImpactInput {
  /** Files that changed (project-relative, or absolute under the project root). */
  files?: readonly string[];
  /** The walk, built by `@shrkcrft/graph`. Without it the method is `file-name`. */
  graph?: ITestImpactGraphSource;
  /** What the caller knows about the index when it has no graph to hand over (missing, corrupt, timed out). */
  index?: ITestImpactIndex;
  /** Stop the walk at this depth; the result says so (`depth-limit`). */
  maxDepth?: number;
}

export interface ITestImpactInputRecord {
  path: string;
  state: TestImpactInputState;
  inGraph: boolean;
}

export interface ITestImpactSpecReason {
  kind: TestImpactReasonKind;
  /** The input the spec follows from (`imports-changed`, `sibling`). */
  via?: string;
  /** Edges from that input to the spec (`imports-changed`). */
  distance?: number;
  /** How many inputs reach the spec at that distance (`imports-changed`). */
  viaCount?: number;
  /** True when the shortest path used an edge of the previous generation (a deleted input). */
  historicalEdges?: boolean;
}

export interface ITestImpactSpec {
  path: string;
  project: string;
  reasons: readonly ITestImpactSpecReason[];
}

export interface ITestImpactImpactedProject {
  name: string;
  root: string;
  /** 0 when the project holds an input. */
  minDistance: number;
  /** Inputs and reached files in the project. */
  files: number;
  selectedSpecs: number;
}

export interface ITestImpactTestProject {
  name: string;
  root: string;
  selectedSpecs: number;
}

export interface IUnclassifiedTestCandidate {
  path: string;
  project: string;
  distance: number;
  via: string;
}

export interface ITestImpactCompletenessReason {
  code: TestImpactCompletenessCode;
  detail: string;
}

export interface ITestImpact {
  schema: typeof TEST_IMPACT_SCHEMA;
  inputs: readonly ITestImpactInputRecord[];
  index: ITestImpactIndex;
  analysis: {
    method: TestImpactMethod;
    edgeKinds: readonly string[];
    followsTypeOnly: boolean;
    followsDynamic: boolean;
    maxDepth: number | null;
    blindTo: readonly string[];
  };
  completeness: {
    status: TestImpactCompletenessStatus;
    reasons: readonly ITestImpactCompletenessReason[];
  };
  verdict: 'pass' | 'not-verified';
  coverage: IVerdictCoverage;
  specs: readonly ITestImpactSpec[];
  impactedProjects: readonly ITestImpactImpactedProject[];
  testProjects: readonly ITestImpactTestProject[];
  unclassifiedTestCandidates: readonly IUnclassifiedTestCandidate[];
  totals: {
    specs: number;
    impactedProjects: number;
    testProjects: number;
  };
}

/** What a file-name analysis cannot see. */
const FILE_NAME_BLIND_TO: readonly string[] = [
  'every import: no graph walk ran, so a spec that imports a changed file under another name is not found',
];

const TEST_PATTERNS: Array<(f: string) => string | null> = [
  (f) => (/\.(spec|test)\.[jt]sx?$/.test(f) ? f : null),
  (f) => f.replace(/^src\//, 'tests/').replace(/\.(ts|tsx|js|jsx)$/, '.spec.$1'),
  (f) => f.replace(/^src\//, 'tests/').replace(/\.(ts|tsx|js|jsx)$/, '.test.$1'),
  (f) => f.replace(/\.([tj]s)$/, '.spec.$1'),
  (f) => f.replace(/\.([tj]s)$/, '.test.$1'),
  // Guard on `.tsx`: a bare `.replace(/\.tsx$/, …)` is a no-op on a `.ts`
  // file, so it would echo the input source file back as its own "test".
  (f) => (/\.tsx$/.test(f) ? f.replace(/\.tsx$/, '.test.tsx') : null),
  (f) => (/\.tsx$/.test(f) ? f.replace(/\.tsx$/, '.spec.tsx') : null),
  (f) => {
    const parsed = nodePath.parse(f);
    if (!parsed.name) return null;
    return nodePath.join(parsed.dir, '__tests__', `${parsed.name}.test${parsed.ext}`);
  },
  (f) => {
    const parsed = nodePath.parse(f);
    if (!parsed.name) return null;
    return nodePath.join(parsed.dir, '__tests__', `${parsed.name}.spec${parsed.ext}`);
  },
];

const REASON_ORDER: Readonly<Record<TestImpactReasonKind, number>> = { changed: 0, sibling: 1, 'imports-changed': 2 };
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface IMergedEntry extends ITestImpactClosureEntry {
  historical: boolean;
}

/**
 * THE test-selection authority. Which specs follow from the changed files, by
 * what reasons, and how much of that the analysis can vouch for.
 *
 * With `graph`, the specs are the files the graph tags `test` that the reverse
 * closure of the inputs reaches, plus a changed spec and a spec named after an
 * input. Without it the only evidence is file names: the method is
 * `file-name`, the result `partial` and the verdict NOT VERIFIED.
 *
 * `completeness` says whether the walk can be trusted to the end; `verdict` is
 * `pass` only with a current or refreshed index and a complete walk. An empty
 * selection with `complete` is a graph observation, never a licence to skip
 * verification.
 */
export function analyzeTestImpact(inspection: ISharkcraftInspection, input: ITestImpactInput): ITestImpact {
  const root = inspection.projectRoot;
  const { files, refused } = normalizeInputs(root, input.files ?? []);
  const graph = input.graph;
  const reasons: ITestImpactCompletenessReason[] = [];
  const add = (code: TestImpactCompletenessCode, detail: string): void => {
    reasons.push({ code, detail });
  };
  const index: ITestImpactIndex = graph?.index ?? input.index ?? { state: 'missing', behind: 0, lastIndexedAt: null };
  const projectOf = projectResolver(root);
  const fileExists = (p: string): boolean => existsSync(nodePath.join(root, p));
  const isTest = (p: string): boolean => (graph ? graph.isTestFile(p) : /\.(?:test|spec)\.[jt]sx?$/.test(p));

  const records: ITestImpactInputRecord[] = [];
  const reached = new Map<string, IMergedEntry>();
  /** Inputs the analysis could not walk from. */
  const unexamined = new Set<string>();
  let maxDepthReported: number | null = null;

  if (files.length === 0 && refused.length === 0) add('no-inputs', 'no input files were given');
  for (const r of refused) add('input-outside-workspace', `${r} resolves outside the workspace root and is not analyzed`);

  if (graph) {
    const floored = input.maxDepth !== undefined && Number.isFinite(input.maxDepth) ? Math.floor(input.maxDepth) : 0;
    const maxDepth = floored >= 1 ? floored : undefined;
    maxDepthReported = maxDepth ?? null;
    const currentRoots: string[] = [];
    const deletedRoots: string[] = [];
    for (const p of files) {
      const inGraph = graph.hasFile(p);
      records.push({ path: p, state: !fileExists(p) ? 'deleted' : inGraph ? 'modified' : 'added', inGraph });
      if (inGraph) currentRoots.push(p);
      else if (!fileExists(p)) deletedRoots.push(p);
      else {
        unexamined.add(p);
        add('input-not-in-graph', `${p} is not a file of the indexed generation`);
      }
    }
    const rootSet = new Set(currentRoots);
    const historyGroups = new Map<string, { distance: number; via: string; paths: string[] }>();

    // The first observation of the analysis context, before the walk.
    const observation = files.length > 0 ? graph.observe(files) : undefined;
    const depthLimited = new Set<string>();
    const walkOptions = maxDepth !== undefined ? { maxDepth } : {};

    if (currentRoots.length > 0) {
      const c = graph.closure(currentRoots, walkOptions);
      if (c.depthLimited) depthLimited.add('current generation');
      for (const [p, e] of c.reached) mergeInto(reached, p, e, false);
    }

    if (deletedRoots.length > 0) {
      const history = graph.previous();
      const found: string[] = [];
      // The importers the current generation holds as unresolved imports naming a deleted input
      // (a file that gained the import after the previous generation) continue from the input.
      const afterHistory = new Map<string, string[]>();
      for (const p of deletedRoots) {
        for (const u of graph.unresolvedImportsNaming(p)) {
          if (!graph.hasFile(u.importer) || rootSet.has(u.importer)) continue;
          const list = afterHistory.get(p) ?? [];
          list.push(u.importer);
          afterHistory.set(p, list);
        }
        if (history?.hasFile(p)) found.push(p);
        else {
          unexamined.add(p);
          add('deleted-file-history-unavailable', `${p} is deleted and is in neither retained generation (or the previous one could not be read)`);
        }
      }
      for (const p of afterHistory.keys()) unexamined.delete(p);
      for (const [p, importers] of afterHistory) {
        for (const imp of importers) mergeInto(reached, imp, { distance: 1, via: p, viaCount: 1 }, true);
        const key = `1\0${p}`;
        const g = historyGroups.get(key) ?? { distance: 1, via: p, paths: [] as string[] };
        g.paths.push(...importers);
        historyGroups.set(key, g);
      }
      if (history && found.length > 0) {
        const old = history.closure(found, walkOptions);
        if (old.depthLimited) depthLimited.add('previous generation');
        // Continue in the current generation from the reached files that still
        // exist, with the distance they already have.
        for (const [p, e] of old.reached) {
          if (!graph.hasFile(p) || rootSet.has(p)) continue;
          mergeInto(reached, p, e, true);
          const key = `${e.distance}\0${e.via}`;
          const g = historyGroups.get(key) ?? { distance: e.distance, via: e.via, paths: [] };
          g.paths.push(p);
          historyGroups.set(key, g);
        }
      }
      {
        const groups = historyGroups;
        for (const g of [...groups.values()].sort((a, b) => a.distance - b.distance || byCode(a.via, b.via))) {
          const left = maxDepth !== undefined ? maxDepth - g.distance : undefined;
          if (left !== undefined && left <= 0) {
            depthLimited.add('current generation, after the previous one');
            continue;
          }
          const cont = graph.closure(g.paths, left !== undefined ? { maxDepth: left } : {});
          if (cont.depthLimited) depthLimited.add('current generation, after the previous one');
          for (const [p, e] of cont.reached) {
            if (rootSet.has(p)) continue;
            mergeInto(reached, p, { distance: g.distance + e.distance, via: g.via, viaCount: 1 }, true);
          }
        }
      }
    }
    if (depthLimited.size > 0) {
      add('depth-limit', `the walk stopped at depth ${maxDepth} (${[...depthLimited].sort(byCode).join('; ')})`);
    }

    // A deleted input's importers hold an unresolved import because of the deletion itself; that is the history walk's case.
    for (const p of files.filter((f) => fileExists(f))) {
      for (const u of graph.unresolvedImportsNaming(p)) {
        add('unresolved-input', `${u.importer} imports "${u.specifier}", which the graph could not resolve and which may name ${p}`);
      }
    }

    if (index.state !== 'current' && index.state !== 'refreshed') {
      add(
        'index-not-current',
        `the index is ${index.state}${index.behind > 0 ? `, ${index.behind} change(s) behind the working tree` : ''}${index.reason ? ` (${index.reason})` : ''}`,
      );
    }

    // The analysis context: did the tree move while the walk ran?
    if (observation) {
      const scope = new Set<string>([...files, ...reached.keys()]);
      const dirs = new Set<string>();
      for (const p of scope) dirs.add(nodePath.posix.dirname(p));
      const o2 = observation.finish({ projectDirs: [...dirs].sort(byCode) });
      if (o2.configuration.length > 0) {
        add('graph-inputs-changed', `a configuration input changed during the analysis: ${[...o2.configuration].sort(byCode).join(', ')}`);
      }
      if (o2.timedOut) add('analysis-timed-out', 'the second observation did not finish before the deadline');
      for (const ch of o2.changes) {
        if (scope.has(ch.path) || isTest(ch.path)) {
          add('changed-during-analysis', `${ch.path} was ${ch.state} during the analysis`);
        } else if (ch.state === 'deleted') {
          // A deleted file can have shadowed an input (`foo.ts` over `foo/index.ts`): one with importers counts.
          if ((ch.importers ?? 0) > 0) add('changed-during-analysis', `${ch.path} was deleted during the analysis and had importers`);
        } else if (ch.imports === undefined) {
          add('changed-during-analysis', `${ch.path} was ${ch.state} during the analysis and its imports could not be read`);
        } else if (ch.imports.some((t) => scope.has(t))) {
          add('changed-during-analysis', `${ch.path} was ${ch.state} during the analysis and now imports a file of the analysis`);
        }
      }
    }
  } else {
    for (const p of files) records.push({ path: p, state: fileExists(p) ? 'modified' : 'deleted', inGraph: false });
    add('method-file-name', 'no code-graph walk was available; the specs are the ones named after an input');
    add('index-not-current', `no usable index (${index.state})${index.reason ? `: ${index.reason}` : ''}`);
  }

  // Specs: a changed spec, a spec named after an input, a spec the walk reached.
  const specs = new Map<string, ITestImpactSpecReason[]>();
  const addReason = (path: string, r: ITestImpactSpecReason): void => {
    const list = specs.get(path) ?? [];
    list.push(r);
    specs.set(path, list);
  };
  for (const rec of records) {
    if (isTest(rec.path) && fileExists(rec.path)) addReason(rec.path, { kind: 'changed' });
  }
  for (const rec of records) {
    if (isTest(rec.path)) continue;
    for (const c of siblingCandidates(rec.path)) {
      if (c !== rec.path && isSpecFileInside(root, c, graph)) addReason(c, { kind: 'sibling', via: rec.path });
    }
  }
  for (const [p, e] of reached) {
    if (!isTest(p)) continue;
    addReason(p, {
      kind: 'imports-changed',
      via: e.via,
      distance: e.distance,
      viaCount: e.viaCount,
      ...(e.historical ? { historicalEdges: true } : {}),
    });
  }

  // Reached files the graph does not tag `test` whose name says they are one (§14.4).
  const unclassified: IUnclassifiedTestCandidate[] = [];
  for (const [p, e] of reached) {
    if (isTest(p) || !looksLikeTestFile(p)) continue;
    unclassified.push({ path: p, project: projectOf(p).name, distance: e.distance, via: e.via });
  }
  unclassified.sort((a, b) => byCode(a.path, b.path));
  if (unclassified.length > 0) {
    const names = unclassified.map((u) => u.path);
    add(
      'unclassified-test-candidates',
      `${unclassified.length} reached file(s) look like tests but are not tagged test: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}`,
    );
  }

  const specList: ITestImpactSpec[] = [...specs.entries()]
    .map(([path, rs]) => ({
      path,
      project: projectOf(path).name,
      reasons: [...rs].sort((a, b) => REASON_ORDER[a.kind] - REASON_ORDER[b.kind] || byCode(a.via ?? '', b.via ?? '')),
    }))
    .sort((a, b) => byCode(a.path, b.path));

  // Projects, by the one ownership rule (AD-9).
  const impacted = new Map<string, ITestImpactImpactedProject>();
  const key = (p: { name: string; root: string }): string => `${p.root}\0${p.name}`;
  const touch = (path: string, distance: number): void => {
    const p = projectOf(path);
    const cur = impacted.get(key(p)) ?? { name: p.name, root: p.root, minDistance: distance, files: 0, selectedSpecs: 0 };
    cur.files += 1;
    cur.minDistance = Math.min(cur.minDistance, distance);
    impacted.set(key(p), cur);
  };
  const inputPaths = new Set(records.map((r) => r.path));
  for (const rec of records) touch(rec.path, 0);
  for (const [p, e] of reached) if (!inputPaths.has(p)) touch(p, e.distance);
  const testProjects = new Map<string, ITestImpactTestProject>();
  for (const s of specList) {
    const p = projectOf(s.path);
    const tp = testProjects.get(key(p)) ?? { name: p.name, root: p.root, selectedSpecs: 0 };
    tp.selectedSpecs += 1;
    testProjects.set(key(p), tp);
    const ip = impacted.get(key(p));
    if (ip) ip.selectedSpecs += 1;
    else impacted.set(key(p), { name: p.name, root: p.root, minDistance: reached.get(s.path)?.distance ?? 0, files: 0, selectedSpecs: 1 });
  }
  const projectOrder = (a: { name: string; root: string }, b: { name: string; root: string }): number =>
    byCode(a.name, b.name) || byCode(a.root, b.root);
  const impactedProjects = [...impacted.values()].sort(projectOrder);
  const testProjectList = [...testProjects.values()].sort(projectOrder);

  const examined = graph ? records.length - unexamined.size : 0;
  const status: TestImpactCompletenessStatus =
    reasons.length === 0
      ? 'complete'
      : reasons.some((r) => r.code === 'graph-inputs-changed') || (graph !== undefined && (files.length === 0 || examined === 0))
        ? 'none'
        : 'partial';
  const indexOk = index.state === 'current' || index.state === 'refreshed';
  const verdict: 'pass' | 'not-verified' = indexOk && status === 'complete' ? 'pass' : 'not-verified';
  const missed = [...(graph ? [...unexamined] : records.map((r) => r.path)), ...refused].sort(byCode);
  const coverage: IVerdictCoverage = {
    unit: 'input files',
    expected: records.length + refused.length,
    examined,
    ...(missed.length > 0 ? { unexamined: missed.slice(0, 20), unexaminedTotal: missed.length } : {}),
    ...(verdict === 'not-verified'
      ? { reason: [...new Set(reasons.map((r) => r.code))].sort(byCode).join(', ') }
      : {}),
  };

  return {
    schema: TEST_IMPACT_SCHEMA,
    inputs: [...records].sort((a, b) => byCode(a.path, b.path)),
    index,
    analysis: {
      method: graph ? 'import-graph' : 'file-name',
      edgeKinds: graph ? [...graph.analysis.edgeKinds] : [],
      followsTypeOnly: graph ? graph.analysis.followsTypeOnly : false,
      followsDynamic: graph ? graph.analysis.followsDynamic : false,
      maxDepth: maxDepthReported,
      blindTo: graph ? [...graph.analysis.blindTo] : [...FILE_NAME_BLIND_TO],
    },
    completeness: {
      status,
      reasons: reasons.sort((a, b) => byCode(a.code, b.code) || byCode(a.detail, b.detail)),
    },
    verdict,
    coverage,
    specs: specList,
    impactedProjects,
    testProjects: testProjectList,
    unclassifiedTestCandidates: unclassified,
    totals: { specs: specList.length, impactedProjects: impactedProjects.length, testProjects: testProjectList.length },
  };
}

/**
 * Fold one reach into a file's best: the smaller distance wins; at an equal
 * distance the smaller `via` and the tied count. A reach through the previous
 * generation is historical only when no current path is as short. Across a
 * continuation from the previous generation `viaCount` counts the tied inputs
 * the walks name (a lower bound when two continuations name one input).
 */
function mergeInto(into: Map<string, IMergedEntry>, path: string, e: ITestImpactClosureEntry, historical: boolean): void {
  const cur = into.get(path);
  if (!cur || e.distance < cur.distance) {
    into.set(path, { ...e, historical });
    return;
  }
  if (e.distance > cur.distance) return;
  into.set(path, {
    distance: cur.distance,
    via: e.via < cur.via ? e.via : cur.via,
    viaCount: e.via === cur.via ? Math.max(cur.viaCount, e.viaCount) : cur.viaCount + e.viaCount,
    historical: cur.historical && historical,
  });
}

/** Inputs resolved against the root; one that leaves it (`..`, absolute elsewhere, or a symlink escape) is refused, not analyzed. */
function normalizeInputs(root: string, input: readonly string[]): { files: string[]; refused: string[] } {
  const out = new Set<string>();
  const refused = new Set<string>();
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = root;
  }
  for (const raw of input) {
    let f = raw.trim().replace(/\\/g, '/');
    if (f.length === 0) continue;
    const abs = nodePath.resolve(root, f);
    const rel = nodePath.relative(root, abs).split(nodePath.sep).join('/');
    if (rel === '' || rel === '..' || rel.startsWith('../') || nodePath.isAbsolute(rel)) {
      refused.add(raw.trim());
      continue;
    }
    f = rel;
    if (!isInsideRealRoot(realRoot, abs)) {
      refused.add(raw.trim());
      continue;
    }
    out.add(f);
  }
  return { files: [...out].sort(byCode), refused: [...refused].sort(byCode) };
}

/** True when `abs` does not exist, or its real path is inside the real root. */
function isInsideRealRoot(realRoot: string, abs: string): boolean {
  if (!existsSync(abs)) {
    // A path that does not exist (a deleted input): its nearest existing parent decides.
    const parent = nodePath.dirname(abs);
    return parent === abs ? false : isInsideRealRoot(realRoot, parent);
  }
  try {
    const real = realpathSync(abs);
    const r = nodePath.relative(realRoot, real);
    return r === '' || !(r === '..' || r.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(r));
  } catch {
    return false;
  }
}

/** A sibling spec is a regular file whose real path is inside the root (a symlink out of the root is not one, indexed or not). */
function isSpecFileInside(root: string, rel: string, graph: ITestImpactGraphSource | undefined): boolean {
  if (graph !== undefined && !graph.hasFile(rel) && !existsSync(nodePath.join(root, rel))) return false;
  const abs = nodePath.join(root, rel);
  try {
    if (!lstatSync(abs, { throwIfNoEntry: false })) return false;
    if (!statSync(abs).isFile()) return false;
    return isInsideRealRoot(realpathSync(root), abs);
  } catch {
    return false;
  }
}

function siblingCandidates(file: string): string[] {
  const out: string[] = [];
  for (const fn of TEST_PATTERNS) {
    const c = fn(file);
    if (c) out.push(c.split(nodePath.sep).join('/'));
  }
  return [...new Set(out)];
}

/** `spec` or `test` as a dot- or dash-separated part of the file name, or a file under an `e2e` directory. */
function looksLikeTestFile(path: string): boolean {
  const segments = path.split('/');
  if (segments.slice(0, -1).includes('e2e')) return true;
  const parts = (segments[segments.length - 1] ?? '').split(/[.-]/);
  return parts.includes('spec') || parts.includes('test');
}

function projectResolver(root: string): (path: string) => { name: string; root: string } {
  const byDir = new Map<string, { name: string; root: string }>();
  return (path) => {
    const dir = nodePath.posix.dirname(path);
    const hit = byDir.get(dir);
    if (hit) return hit;
    const owner = resolveOwningProject(root, dir);
    const value = owner ? { name: owner.name, root: owner.root } : { name: '(outside the workspace)', root: '.' };
    byDir.set(dir, value);
    return value;
  };
}

/** The repository's whole-suite test command, or why it has none. Never a targeted command. */
export function wholeSuiteTestCommand(inspection: ISharkcraftInspection): { display?: string; nothingToRun?: string } {
  const r = buildWorkspaceCommand(inspection.workspace, { kind: WorkspaceCommandKind.Script, name: 'test' });
  return r.ok ? { display: r.command.display } : { nothingToRun: `nothing to run — ${r.refusal.reason}` };
}

/** A repository- or input-derived string made printable: control characters (newline, ESC, …) are written JSON-style, so no input can forge a line or an escape sequence. */
export function printableTestImpactText(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
const q = printableTestImpactText;

export interface IRenderTestImpactOptions {
  /** Shapes the text only; the JSON carries every list. */
  limit?: number;
}

/** The text a consumer prints for a v2 result. It names the whole-suite command, never a targeted one. */
export function renderTestImpactText(
  r: ITestImpact,
  inspection: ISharkcraftInspection,
  options: IRenderTestImpactOptions = {},
): string {
  const limit = options.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : 10;
  const out: string[] = [];
  const more = (n: number): string => (n > limit ? `  … ${n - limit} more (all of them in --json)\n` : '');
  out.push(
    `Test impact: ${r.verdict === 'pass' ? 'PASS' : 'NOT VERIFIED'} (${r.analysis.method}, index ${q(r.index.state)}${r.index.behind > 0 ? `, ${r.index.behind} behind` : ''})\n`,
  );
  out.push(`Inputs: ${r.inputs.length}\n`);
  out.push(`Selected specs: ${r.totals.specs}\n`);
  for (const s of r.specs.slice(0, limit)) {
    const why = s.reasons
      .map((x) =>
        x.kind === 'imports-changed'
          ? `imports-changed via ${q(x.via ?? '')} (distance ${x.distance}${(x.viaCount ?? 1) > 1 ? `, ${x.viaCount} inputs` : ''}${x.historicalEdges ? ', historical' : ''})`
          : x.kind === 'sibling'
            ? `sibling of ${q(x.via ?? '')}`
            : 'changed',
      )
      .join('; ');
    out.push(`  + ${q(s.path)}  [${q(s.project)}] ${why}\n`);
  }
  out.push(more(r.specs.length));
  out.push(`Impacted projects: ${r.totals.impactedProjects} (test projects: ${r.totals.testProjects})\n`);
  for (const p of r.impactedProjects.slice(0, limit)) {
    out.push(`  - ${q(p.name)} (${q(p.root)}) distance ${p.minDistance}, ${p.files} file(s), ${p.selectedSpecs} spec(s)\n`);
  }
  out.push(more(r.impactedProjects.length));
  if (r.unclassifiedTestCandidates.length > 0) {
    out.push(`Files that look like tests but are not classified as such: ${r.unclassifiedTestCandidates.length}\n`);
    for (const u of r.unclassifiedTestCandidates.slice(0, limit)) out.push(`  ? ${q(u.path)}  [${q(u.project)}] distance ${u.distance}\n`);
    out.push(more(r.unclassifiedTestCandidates.length));
  }
  out.push(`Completeness: ${r.completeness.status}\n`);
  for (const c of r.completeness.reasons.slice(0, limit)) out.push(`  ! ${c.code}: ${q(c.detail)}\n`);
  out.push(more(r.completeness.reasons.length));
  out.push(`Blind to: ${r.analysis.blindTo.map(q).join('; ')}.\n`);
  if (r.completeness.status === 'complete' && r.specs.length === 0) {
    out.push(
      'No spec imports the changed files, in the graph as indexed. This is an observation about static imports only; it never authorizes skipping verification.\n',
    );
  } else if (r.verdict === 'pass') {
    out.push('The selection is a static-import observation; it does not show that the specs ran or passed.\n');
  }
  const whole = wholeSuiteTestCommand(inspection);
  out.push(
    whole.display
      ? `Whole-suite test command (not a targeted one): $ ${q(whole.display)}\n`
      : `Whole-suite test command: ${q(whole.nothingToRun ?? 'nothing to run')}\n`,
  );
  return out.join('');
}

/** The short lines a review packet prints for a v2 result (specs are capped; the packet JSON has them all). */
export function testImpactSummaryLines(r: ITestImpact, max: number): string[] {
  const lines = [
    `Verdict: ${r.verdict === 'pass' ? 'pass' : 'NOT VERIFIED'} (${r.analysis.method}, index ${r.index.state}, completeness ${r.completeness.status})`,
    `Selected specs: ${r.totals.specs}; impacted projects: ${r.totals.impactedProjects}`,
  ];
  for (const s of r.specs.slice(0, max)) lines.push(`${q(s.path)} [${q(s.project)}]`);
  if (r.specs.length > max) lines.push(`… ${r.specs.length - max} more spec(s)`);
  for (const c of r.completeness.reasons.slice(0, max)) lines.push(`not complete — ${c.code}: ${q(c.detail)}`);
  return lines;
}

export function suggestTestPathFor(file: string): string {
  // Most idiomatic suggestion for "where should this test live?".
  if (/\.tsx$/.test(file)) return file.replace(/\.tsx$/, '.test.tsx');
  if (file.startsWith('src/')) {
    return file.replace(/^src\//, 'tests/').replace(/\.([tj]s)$/, '.spec.$1');
  }
  return file.replace(/\.([tj]s)$/, '.spec.$1');
}
