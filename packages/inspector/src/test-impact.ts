import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IVerdictCoverage } from '@shrkcrft/core';
import { renderPosixCommand } from '@shrkcrft/shared';
import { resolveOwningProject } from '@shrkcrft/workspace';
import { createRealRootGuard } from './real-root-guard.ts';
import { resolveWorkspaceGates } from './resolve-workspace-gates.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';
import type {
  ITestImpactClosureEntry,
  ITestImpactGraphSource,
  ITestImpactIndex,
} from './test-impact-graph-source.ts';
import type { IUncommandedTestProject } from './i-uncommanded-test-project.ts';
import type { IUntrustedTestCommandsRejection } from './i-untrusted-test-commands-rejection.ts';
import type { ITestAttempt, ITestCommand, ITestSelection } from './tests-selection-contract.ts';
import { WorkspaceGate } from './workspace-gate.ts';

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
  | 'analysis-timed-out'
  | 'spec-outside-workspace';

export interface ITestImpactInput {
  /** Files that changed (project-relative, or absolute under the project root). */
  files?: readonly string[];
  /** The walk, built by `@shrkcrft/graph`. Without it the method is `file-name`. */
  graph?: ITestImpactGraphSource;
  /** What the caller knows about the index when it has no graph to hand over (missing, corrupt, timed out). */
  index?: ITestImpactIndex;
  /** Inputs that are planned targets (not yet files): reported as not in the graph, never as deleted. */
  planned?: readonly string[];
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
  /**
   * Files the graph tags `test` that a runner does not execute as specs (no `.spec.` or `.test.`
   * part in the name: `__tests__/helpers.ts`, `__mocks__/x.ts`), reached by the walk or given as
   * inputs, sorted. The walk continues through them, so the specs that import them are selected;
   * they are never in `specs`, so `tests confirm` never expects them to run.
   */
  testSupport: readonly string[];
  totals: {
    specs: number;
    impactedProjects: number;
    testProjects: number;
  };
  /**
   * The confirmable selection and the commands that run it, added by `buildTestImpactSelection`
   * (the CLI and the MCP server call it; `analyzeTestImpact` alone does not). Absent when no
   * generation was analyzed (`selectionUnavailable` says why).
   */
  selection?: ITestSelection;
  /** The attempt the printed commands write their reports into. The CLI creates its directory; the MCP server never does. */
  attempt?: ITestAttempt;
  /** One command per test project with selected specs, numbered `0, 1, …` in print order. */
  commands?: readonly ITestCommand[];
  /** The test projects that got no command (no local `testCommands` template fits), each with its reason. */
  uncommanded?: readonly IUncommandedTestProject[];
  /** Pack `testCommands` that were refused (local configuration only); also printed to stderr by the CLI. */
  untrustedTestCommands?: readonly IUntrustedTestCommandsRejection[];
  /** Why no selection was made, when there is no `selection`. */
  selectionUnavailable?: string;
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
  const planned = new Set((input.planned ?? []).map((x) => nodePath.posix.normalize(x.replace(/\\/g, '/'))));
  const fileExists = (p: string): boolean => existsSync(nodePath.join(root, p));
  const specFileInside = specFileInsideGuard(root, graph);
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
      const missing = !fileExists(p);
      const isPlanned = missing && !inGraph && planned.has(p);
      records.push({ path: p, state: isPlanned ? 'added' : missing ? 'deleted' : inGraph ? 'modified' : 'added', inGraph });
      if (inGraph) currentRoots.push(p);
      else if (isPlanned) {
        unexamined.add(p);
        add('input-not-in-graph', `${p} is a planned target that does not exist yet`);
      } else if (missing) deletedRoots.push(p);
      else {
        unexamined.add(p);
        add('input-not-in-graph', `${p} is not a file of the indexed generation`);
      }
    }
    const rootSet = new Set(currentRoots);
    const live = new Map<string, ITestImpactClosureEntry>();
    const hist = new Map<string, { distance: number; roots: Set<string> }>();
    const historyGroups = new Map<string, { distance: number; via: string; paths: string[] }>();

    // The first observation of the analysis context, before the walk.
    const observation = files.length > 0 ? graph.observe(files) : undefined;
    const depthLimited = new Set<string>();
    const walkOptions = maxDepth !== undefined ? { maxDepth } : {};

    // Two walks over the live inputs: from the files that are not specs, and from the specs, so a changed
    // spec that imports another input is also reached (imports-changed) without being its own root.
    for (const group of [currentRoots.filter((p) => !isTest(p)), currentRoots.filter((p) => isTest(p))]) {
      if (group.length === 0) continue;
      const c = graph.closure(group, walkOptions);
      if (c.depthLimited) depthLimited.add('current generation');
      for (const [p, e] of c.reached) if (!rootSet.has(p) || isTest(p)) addLive(live, p, e);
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
        for (const imp of importers) addHist(hist, imp, 1, p);
        const key = `1\0${p}`;
        const g = historyGroups.get(key) ?? { distance: 1, via: p, paths: [] as string[] };
        g.paths.push(...importers);
        historyGroups.set(key, g);
      }
      if (history && found.length > 0) {
        // One walk per deleted input, so every reach names the input it came from.
        for (const root of found) {
          const old = history.closure([root], walkOptions);
          if (old.depthLimited) depthLimited.add('previous generation');
          // Continue in the current generation from the reached files that still
          // exist, with the distance they already have.
          for (const [p, e] of old.reached) {
            if (!graph.hasFile(p) || rootSet.has(p)) continue;
            addHist(hist, p, e.distance, root);
            const key = `${e.distance}\0${root}`;
            const g = historyGroups.get(key) ?? { distance: e.distance, via: root, paths: [] };
            g.paths.push(p);
            historyGroups.set(key, g);
          }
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
            addHist(hist, p, g.distance + e.distance, g.via);
          }
        }
      }
    }
    for (const [p, e] of finalizeReach(live, hist)) reached.set(p, e);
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
  const support = new Set<string>();
  for (const rec of records) {
    if (!isTest(rec.path) || !fileExists(rec.path)) continue;
    if (isTestSupportFile(rec.path)) support.add(rec.path);
    else addReason(rec.path, { kind: 'changed' });
  }
  for (const rec of records) {
    if (isTest(rec.path)) continue;
    for (const c of siblingCandidates(rec.path)) {
      if (c !== rec.path && specFileInside(c)) addReason(c, { kind: 'sibling', via: rec.path });
    }
  }
  for (const [p, e] of reached) {
    if (!isTest(p)) continue;
    if (isTestSupportFile(p)) {
      support.add(p);
      continue;
    }
    // A spec that reaches the graph through a symlink out of the root is never selected (a runner would execute it).
    if (!specFileInside(p)) {
      add('spec-outside-workspace', `${p} is reached through the graph but its real path is outside the workspace root; it is not selected`);
      continue;
    }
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
  // An input that looks like a test but is not tagged one is a candidate too (§14.4, extended to inputs).
  for (const rec of records) {
    if (rec.state !== 'deleted' && !isTest(rec.path) && looksLikeTestFile(rec.path)) {
      unclassified.push({ path: rec.path, project: projectOf(rec.path).name, distance: 0, via: rec.path });
    }
  }
  unclassified.sort((a, b) => byCode(a.path, b.path));
  if (unclassified.length > 0) {
    const names = unclassified.map((u) => u.path);
    add(
      'unclassified-test-candidates',
      `${unclassified.length} file(s) look like tests but are not tagged test: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}`,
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
    testSupport: [...support].sort(byCode),
    totals: { specs: specList.length, impactedProjects: impactedProjects.length, testProjects: testProjectList.length },
  };
}

/** A reach from the live inputs: the smaller distance wins; at an equal distance the smaller `via` and the sum of the (disjoint) tied roots. */
function addLive(into: Map<string, ITestImpactClosureEntry>, path: string, e: ITestImpactClosureEntry): void {
  const cur = into.get(path);
  if (!cur || e.distance < cur.distance) into.set(path, { ...e });
  else if (e.distance === cur.distance) {
    into.set(path, { distance: cur.distance, via: e.via < cur.via ? e.via : cur.via, viaCount: cur.viaCount + e.viaCount });
  }
}

/** A reach through the previous generation, by the deleted input it came from; the roots at the shortest distance are kept as a set. */
function addHist(into: Map<string, { distance: number; roots: Set<string> }>, path: string, distance: number, root: string): void {
  const cur = into.get(path);
  if (!cur || distance < cur.distance) into.set(path, { distance, roots: new Set([root]) });
  else if (distance === cur.distance) cur.roots.add(root);
}

/**
 * Combine the live reach and the historical reach. Live inputs and deleted
 * inputs are different roots, so a tie counts both; each deleted root counts
 * once however many paths it has. The reach is historical only when no live
 * path is as short.
 */
function finalizeReach(
  live: ReadonlyMap<string, ITestImpactClosureEntry>,
  hist: ReadonlyMap<string, { distance: number; roots: Set<string> }>,
): Map<string, IMergedEntry> {
  const out = new Map<string, IMergedEntry>();
  for (const p of new Set([...live.keys(), ...hist.keys()])) {
    const l = live.get(p);
    const h = hist.get(p);
    const distance = Math.min(l?.distance ?? Infinity, h?.distance ?? Infinity);
    const vias: string[] = [];
    let count = 0;
    if (l && l.distance === distance) {
      vias.push(l.via);
      count += l.viaCount;
    }
    if (h && h.distance === distance) {
      vias.push(...h.roots);
      count += h.roots.size;
    }
    out.set(p, { distance, via: vias.sort(byCode)[0]!, viaCount: count, historical: !(l && l.distance === distance) });
  }
  return out;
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

/**
 * A sibling spec is a regular file whose real path is inside the root (a symlink out of the root is not one, indexed or not).
 * The containment is the shared {@link createRealRootGuard}, made once per analysis; a root that cannot be resolved admits nothing (the `realpathSync` throws into the catch).
 */
function specFileInsideGuard(root: string, graph: ITestImpactGraphSource | undefined): (rel: string) => boolean {
  let insideRoot: ((rel: string) => boolean) | undefined;
  return (rel) => {
    if (graph !== undefined && !graph.hasFile(rel) && !existsSync(nodePath.join(root, rel))) return false;
    const abs = nodePath.join(root, rel);
    try {
      if (!lstatSync(abs, { throwIfNoEntry: false })) return false;
      if (!statSync(abs).isFile()) return false;
      insideRoot ??= createRealRootGuard(realpathSync(root));
      return insideRoot(rel);
    } catch {
      return false;
    }
  };
}

function siblingCandidates(file: string): string[] {
  const out: string[] = [];
  for (const fn of TEST_PATTERNS) {
    const c = fn(file);
    if (c) out.push(c.split(nodePath.sep).join('/'));
  }
  return [...new Set(out)];
}

/**
 * A test-tagged file that is NOT an expected spec: a TypeScript or JavaScript file under `__tests__/` or
 * `__mocks__/` whose name has no `.spec.` or `.test.` part (a helper or a mock). Every other test-tagged file
 * (Go `_test.go`, Python `test_*.py`, JVM `*Test*`, …) stays a spec.
 */
function isTestSupportFile(path: string): boolean {
  const segments = path.split('/');
  const name = segments[segments.length - 1] ?? '';
  return (
    /\.[cm]?[jt]sx?$/.test(name) &&
    segments.slice(0, -1).some((s) => s === '__tests__' || s === '__mocks__') &&
    !/\.(?:spec|test)\./.test(name)
  );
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
  const g = resolveWorkspaceGates(inspection.workspace, [WorkspaceGate.Test]);
  const display = g.displays[0];
  return display !== undefined ? { display } : { nothingToRun: g.nothingToRun[0] ?? 'test: nothing to run' };
}

/** A repository- or input-derived string made printable: control characters (newline, ESC, …) are written JSON-style, so no input can forge a line or an escape sequence. */
export function printableTestImpactText(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
const q = printableTestImpactText;

export interface IRenderTestImpactOptions {
  /** Shapes the text only; the JSON carries every list. */
  limit?: number;
  /** The path the `--json` document was written to (`--out`); the confirm line names it, and names no file when absent. */
  selectionFile?: string;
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
  if (r.testSupport.length > 0) {
    out.push(`Test-support files reached (not specs; the specs that import them are selected): ${r.testSupport.length}\n`);
    for (const f of r.testSupport.slice(0, limit)) out.push(`  ~ ${q(f)}\n`);
    out.push(more(r.testSupport.length));
  }
  if (r.selection && r.attempt && r.commands) {
    const confirmable = r.commands.filter((c) => c.confirmable).length;
    out.push(`Targeted test commands: ${r.commands.length} (SharkCraft runs none of them; run them yourself)\n`);
    for (const c of r.commands.slice(0, limit)) {
      out.push(`  [${c.index}] ${c.confirmable ? '' : '(not confirmable) '}$ ${q(c.display)}\n`);
      const names = c.expectedSpecs.slice(0, limit).map(q).join(', ');
      out.push(`      expects ${c.expectedSpecs.length} spec(s): ${names}${c.expectedSpecs.length > limit ? `, … ${c.expectedSpecs.length - limit} more (all of them in --json)` : ''}\n`);
      if (!c.confirmable && c.unconfirmableReason) out.push(`      ${q(c.unconfirmableReason)}\n`);
    }
    out.push(more(r.commands.length));
    for (const u of (r.uncommanded ?? []).slice(0, limit)) out.push(`  [no command] ${q(u.project)}: ${u.code}: ${q(u.reason)}\n`);
    out.push(more((r.uncommanded ?? []).length));
    if ((r.untrustedTestCommands ?? []).length > 0) {
      out.push(`Pack testCommands refused (local configuration only): ${(r.untrustedTestCommands ?? []).length} (listed on stderr and in --json)\n`);
    }
    out.push(`Attempt: ${r.attempt.id} (reports are written under ${q(r.attempt.dir)})\n`);
    if (r.commands.length > 0 && confirmable === r.commands.length && (r.uncommanded ?? []).length === 0) {
      out.push(
        options.selectionFile !== undefined
          ? `To confirm after running the commands above (the document with this attempt is ${q(options.selectionFile)}):\n  ${q(renderPosixCommand(['shrk', '--cwd', r.selection.workspaceRoot, 'tests', 'confirm', '--selection', options.selectionFile]))}\n`
          : 'To confirm, `tests confirm` needs the selection document of the attempt whose commands you run. This text run wrote none: re-run with `--out <file>` (a new attempt, new commands) or with `--json`, and run the commands of that run.\n',
      );
    } else {
      out.push(
        `This selection cannot be fully confirmed: ${r.commands.length === 0 ? 'no command is configured' : 'a command is not confirmable or a project has no command'}; \`tests confirm\` settles it NOT VERIFIED.\n`,
      );
    }
    out.push('A non-zero exit of a test command is a failure whatever `tests confirm` says: it reads report files and does not observe the process exit status.\n');
  } else if (r.selectionUnavailable) {
    out.push(`No confirmable selection: ${q(r.selectionUnavailable)}\n`);
  }
  const whole = wholeSuiteTestCommand(inspection);
  const targeted = r.commands !== undefined && r.commands.length > 0;
  out.push(
    whole.display
      ? `Whole-suite test command (not a targeted one${r.selection !== undefined && !targeted ? ', not confirmable' : ''}): $ ${q(whole.display)}\n`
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
  if (r.completeness.reasons.length > max) lines.push(`… ${r.completeness.reasons.length - max} more completeness reason(s)`);
  if (r.completeness.status === 'complete' && r.specs.length === 0) {
    lines.push('no spec imports the changed files in the graph as indexed; this is a static-import observation and never authorizes skipping verification');
  }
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
