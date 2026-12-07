import { existsSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as nodePath from 'node:path';
import type { ITestCommandTemplate } from '@shrkcrft/config';
import { inspectWorkspaceSync, resolveOwningProject } from '@shrkcrft/workspace';
import { createRealRootGuard } from './real-root-guard.ts';
import { collectUntrustedTestCommands } from './collect-untrusted-test-commands.ts';
import type { ITestCommandProject } from './i-test-command-project.ts';
import type { IUncommandedTestProject } from './i-uncommanded-test-project.ts';
import { readProjectTestExecutor } from './read-project-test-executor.ts';
import { renderTestCommands } from './render-test-commands.ts';
import type { ISharkcraftInspection } from './sharkcraft-inspector.ts';
import { printableTestImpactText, type ITestImpact, type TestImpactCompletenessCode } from './test-impact.ts';
import type { ITestImpactGraphSource } from './test-impact-graph-source.ts';
import {
  attemptDirectory,
  attemptReportPath,
  computeSelectionId,
  type ITestAttempt,
  type ITestCommand,
  type ITestDependencyFile,
  type ITestSelectionSpec,
} from './tests-selection-contract.ts';

export interface IBuildTestImpactSelectionInput {
  readonly inspection: ISharkcraftInspection;
  /** The graph source the analysis walked: the generation, the fingerprints and the forward closure come from it. */
  readonly graph: ITestImpactGraphSource | undefined;
  /** {@link testSelectionWorkspaceRoot} of the working directory the verb ran in. */
  readonly workspaceRoot: string;
  /** Tests inject the attempt id (random, `[A-Za-z0-9_-]`) and the clock. */
  readonly attemptId?: string;
  readonly now?: Date;
}

/**
 * The root `shrk tests confirm` finds for a working directory: the real path of the nearest
 * ancestor with a workspace marker (`inspectWorkspace({ startDir })`). `tests impact` writes it
 * as `selection.workspaceRoot`, so a selection made in one directory is only confirmed from a
 * directory that has the same root.
 */
export function testSelectionWorkspaceRoot(cwd: string): string {
  const root = inspectWorkspaceSync({ startDir: cwd }).projectRoot;
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** Runner configuration files, looked up in a test project's root and in the workspace root. */
const RUNNER_CONFIG_NAMES: readonly string[] = [
  ...['vitest.config', 'vite.config', 'vitest.workspace', 'jest.config'].flatMap((stem) =>
    ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json'].map((ext) => `${stem}.${ext}`),
  ),
  'jest.preset.js',
  'jest.preset.cjs',
  'jest.preset.mjs',
  'bunfig.toml',
];

const LOCKFILES: readonly string[] = ['bun.lock', 'bun.lockb', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'];

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Completeness codes a re-run alone cannot clear when the index is current: the inputs or the
 * options of this analysis are the cause. On an index that is not current these codes can come from
 * the stale walk itself, so they never make the analysis conclusive there.
 */
const CONCLUSIVE_COMPLETENESS_CODES: ReadonlySet<TestImpactCompletenessCode> = new Set<TestImpactCompletenessCode>([
  'depth-limit',
  'unresolved-input',
  'input-not-in-graph',
  'unclassified-test-candidates',
  'no-inputs',
  'input-outside-workspace',
  'spec-outside-workspace',
]);

/**
 * Codes that cannot be classified from what the analysis records: `deleted-file-history-unavailable`
 * covers both a deleted input that is in no retained generation (a re-run never passes) and a previous
 * generation that could not be read (transient), and only its detail text differs. On a current index
 * the reason promises neither.
 */
const UNDECIDABLE_COMPLETENESS_CODES: ReadonlySet<TestImpactCompletenessCode> = new Set<TestImpactCompletenessCode>([
  'deleted-file-history-unavailable',
]);

/**
 * Why a `not-verified` analysis gets no selection. Conclusively unverifiable only when the index is
 * current and a completeness code is one a re-run alone cannot clear. When the index is not current,
 * or a code is a transient one (an analysis deadline, inputs changed during the walk), verification is
 * temporarily unavailable. A code that cannot be told apart gets a text that promises no pass.
 */
function unconfirmableAnalysisReason(impact: ITestImpact): string {
  const indexOk = impact.index.state === 'current' || impact.index.state === 'refreshed';
  const codes = [...new Set(impact.completeness.reasons.map((r) => r.code))].sort();
  if (indexOk) {
    const conclusive = codes.filter((c) => CONCLUSIVE_COMPLETENESS_CODES.has(c));
    if (conclusive.length > 0) {
      return `the analysis is conclusively unverifiable (${conclusive.join(', ')}): \`tests confirm\` could never settle it pass, so no selection or commands are made; change the inputs or options rather than re-running it`;
    }
    const undecidable = codes.filter((c) => UNDECIDABLE_COMPLETENESS_CODES.has(c));
    if (undecidable.length > 0) {
      return `verification is unavailable (${undecidable.join(', ')}): a re-run may not change this, and \`tests confirm\` cannot settle this analysis pass, so no selection or commands are made`;
    }
  }
  const causes = [...codes, ...(indexOk ? [] : [`index ${impact.index.state}`])];
  return `verification is temporarily unavailable (${causes.join(', ') || 'not verified'}), so no selection or commands are made; a re-run once the cause clears may pass`;
}

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function newAttemptId(): string {
  // Hex: never starts with `-`, so `tests confirm --attempt <id>` cannot read it as a flag.
  return randomBytes(12).toString('hex');
}

/**
 * Add the confirmable selection to a `tests impact` analysis: the `selection`
 * (specs with their SHA-1 from the pinned generation, the dependency digest),
 * the `attempt`, and one command per test project that has selected specs, built
 * by `renderTestCommands` from the LOCAL `testCommands`. It reads files and
 * creates nothing: the attempt is a computed path (`attemptDirectory`), and the
 * CLI creates the directory when it prints the commands.
 *
 * An analysis whose verdict is not `pass` gets none of this (see `unconfirmableAnalysisReason`).
 * The analysis (`verdict`, `completeness`, `specs`) is not changed: a selection
 * with an unconfirmable command or a project with no command is still a valid
 * analysis, and `tests confirm` settles it NOT VERIFIED. Without a graph
 * generation, or when the analysis root is not the workspace root, no selection
 * is made and `selectionUnavailable` says why.
 *
 * The dependency digest is every file in the forward import closure of the
 * selected specs (not the specs themselves), plus the configuration and
 * dependency-resolution inputs: the tsconfig files the resolver reads, the
 * runner config of each test project and of the workspace, the `package.json` and
 * `project.json` on the path from each spec to the root, and the lockfile.
 */
export function buildTestImpactSelection(impact: ITestImpact, input: IBuildTestImpactSelectionInput): ITestImpact {
  const { inspection, graph } = input;
  const untrustedTestCommands = collectUntrustedTestCommands(inspection.packs.validPacks ?? []);
  const base: ITestImpact = { ...impact, untrustedTestCommands };
  const unavailable = (why: string): ITestImpact => ({ ...base, selectionUnavailable: why });

  // `tests confirm` refuses a selection whose analysis verdict is not `pass`, so none is built
  // (no spec pinning, no dependency digest) for an analysis that cannot be confirmed.
  if (impact.verdict !== 'pass') return unavailable(unconfirmableAnalysisReason(impact));

  if (!graph) return unavailable('no code-graph walk ran, so there is no generation to pin the selection to');
  const generation = graph.generation;
  if (generation === undefined) return unavailable('the analyzed snapshot names no generation');
  const root = realOrSelf(input.workspaceRoot);
  if (realOrSelf(inspection.projectRoot) !== root || realOrSelf(graph.projectRoot) !== root) {
    return unavailable(
      `the analysis root (${realOrSelf(graph.projectRoot)}) is not the workspace root \`tests confirm\` finds from this directory (${root}); run from the workspace root`,
    );
  }

  // Specs, pinned to the generation's fingerprints.
  const specs: ITestSelectionSpec[] = [];
  const notPinned: string[] = [];
  for (const s of impact.specs) {
    const sha1 = graph.fingerprintSha1(s.path);
    if (sha1 === undefined) notPinned.push(s.path);
    else specs.push({ path: s.path, sha1 });
  }
  if (notPinned.length > 0) {
    return unavailable(
      `${notPinned.length} selected spec(s) are not in the analyzed generation, so their content cannot be pinned: ${notPinned.slice(0, 5).join(', ')}${notPinned.length > 5 ? ', …' : ''}`,
    );
  }
  specs.sort(byPath);
  const specPaths = specs.map((s) => s.path);

  // The projects the specs belong to (the one ownership rule), in impact's order.
  const projectOf = new Map<string, { project: ITestCommandProject; specs: string[] }>();
  const ownerByDir = new Map<string, ITestCommandProject>();
  for (const path of specPaths) {
    const dir = nodePath.posix.dirname(path);
    let project = ownerByDir.get(dir);
    if (!project) {
      const owner = resolveOwningProject(root, dir);
      const executor = owner ? readProjectTestExecutor(owner) : undefined;
      project = owner
        ? { name: owner.name, root: owner.root, absoluteRoot: owner.absoluteRoot, ...(executor !== undefined ? { executor } : {}) }
        : { name: '(outside the workspace)', root: '.', absoluteRoot: root };
      ownerByDir.set(dir, project);
    }
    const key = `${project.name}\0${project.root}`;
    const group = projectOf.get(key) ?? { project, specs: [] };
    group.specs.push(path);
    projectOf.set(key, group);
  }
  const groups = [...projectOf.values()].sort(
    (a, b) => (a.project.name < b.project.name ? -1 : a.project.name > b.project.name ? 1 : 0) || (a.project.root < b.project.root ? -1 : a.project.root > b.project.root ? 1 : 0),
  );

  // The dependency digest.
  const digest = collectDependencyDigest(graph, root, specPaths, groups.map((g) => g.project));
  if ('outside' in digest) {
    return unavailable(`dependency-outside-workspace: ${printableTestImpactText(digest.outside)} resolves outside the workspace root (or cannot be resolved), so its content is not put in the selection`);
  }
  const dependencyFiles = digest.files;

  // Commands. The selection id hashes the commands without their report paths, and the attempt
  // directory is named by the id, so the commands are rendered twice: once against a stand-in
  // directory (for the id) and once against the real one. Nothing the id hashes depends on the directory.
  const templates: readonly ITestCommandTemplate[] = inspection.config?.testCommands ?? [];
  const renderAll = (attemptDir: string): { commands: ITestCommand[]; uncommanded: IUncommandedTestProject[] } => {
    const commands: ITestCommand[] = [];
    const uncommanded: IUncommandedTestProject[] = [];
    for (const g of groups) {
      const r = renderTestCommands({
        workspaceRoot: root,
        project: g.project,
        specs: g.specs,
        templates,
        commandIndex: commands.length,
        reportPathFor: (i) => attemptReportPath(attemptDir, i),
      });
      if (r.ok) commands.push(...r.commands);
      else uncommanded.push(r.uncommanded);
    }
    return { commands, uncommanded };
  };
  const provisional = renderAll(attemptDirectory(root, '0'.repeat(64), 'provisional'));
  const id = computeSelectionId({
    workspaceRoot: root,
    generation,
    verdict: impact.verdict,
    completenessStatus: impact.completeness.status,
    specs,
    dependencyFiles,
    commands: provisional.commands,
  });
  const now = (input.now ?? new Date()).toISOString();
  const attemptId = input.attemptId ?? newAttemptId();
  const dir = attemptDirectory(root, id, attemptId);
  const attempt: ITestAttempt = { id: attemptId, createdAt: now, dir };
  const final = renderAll(dir);

  return {
    ...base,
    selection: { id, createdAt: now, workspaceRoot: root, generation, specs, dependencyDigest: { files: dependencyFiles } },
    attempt,
    commands: final.commands,
    uncommanded: final.uncommanded,
  };
}

function collectDependencyDigest(
  graph: ITestImpactGraphSource,
  root: string,
  specPaths: readonly string[],
  projects: readonly ITestCommandProject[],
): { files: ITestDependencyFile[] } | { outside: string } {
  const specSet = new Set(specPaths);
  const files = new Map<string, string>();
  const isInsideRealRoot = createRealRootGuard(root);
  // The forward import closure, from the generation's fingerprints.
  for (const p of graph.forwardClosure(specPaths)) {
    if (specSet.has(p)) continue;
    if (!isInsideRealRoot(p)) return { outside: p };
    const sha1 = graph.fingerprintSha1(p);
    if (sha1 !== undefined) files.set(p, sha1);
  }
  // Configuration and dependency-resolution inputs, from the files on disk.
  const config = new Set<string>(graph.resolverConfigFiles());
  const exists = (rel: string): boolean => existsSync(nodePath.join(root, rel));
  for (const dir of ['.', ...projects.map((p) => p.root)]) {
    for (const name of RUNNER_CONFIG_NAMES) {
      const rel = dir === '.' ? name : `${dir}/${name}`;
      if (exists(rel)) config.add(rel);
    }
  }
  const probedDirs = new Set<string>();
  for (const spec of specPaths) {
    let dir = nodePath.posix.dirname(spec);
    for (;;) {
      // A directory probed before had its ancestors probed in the same pass.
      if (probedDirs.has(dir)) break;
      probedDirs.add(dir);
      for (const name of ['package.json', 'project.json']) {
        const rel = dir === '.' ? name : `${dir}/${name}`;
        if (exists(rel)) config.add(rel);
      }
      if (dir === '.' || dir === '' || dir === '/') break;
      dir = nodePath.posix.dirname(dir);
    }
  }
  for (const name of LOCKFILES) if (exists(name)) config.add(name);
  for (const rel of config) {
    if (specSet.has(rel) || files.has(rel)) continue;
    if (!isInsideRealRoot(rel)) return { outside: rel };
    const sha1 = graph.fileSha1(rel);
    if (sha1 !== undefined) files.set(rel, sha1);
  }
  return { files: [...files].map(([path, sha1]) => ({ path, sha1 })).sort(byPath) };
}
