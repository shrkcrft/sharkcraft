/**
 * The selection / attempt / command contract that `shrk tests impact` produces
 * and `shrk tests confirm` reads (alpha.33, plan sections 15 and 21.4).
 *
 * Types and pure functions only: nothing here touches the filesystem. The
 * attempt directory is a path COMPUTATION; the CLI creates it, the MCP server
 * never does.
 */
import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import type { TestCommandScope } from '@shrkcrft/config';
import type { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import type { WorkspaceDisplayShell } from './workspace-display-shell.ts';

/** A selected spec file and the SHA-1 of its content when the selection was made. */
export interface ITestSelectionSpec {
  /** Workspace-relative, forward slashes. */
  readonly path: string;
  readonly sha1: string;
}

/**
 * A file the verification depends on, with its stored SHA-1: every file in the
 * forward import closure of the selected specs, AND the configuration and
 * dependency-resolution inputs of the run (the tsconfig file, the runner
 * config (vitest or jest), the package.json files on the path to the specs and
 * the lockfile). `tests impact` (WP5c) produces them; `tests confirm` treats
 * all of them as sources (`sources-changed`).
 */
export interface ITestDependencyFile {
  /** Workspace-relative, forward slashes. */
  readonly path: string;
  readonly sha1: string;
}

/** The dependency digest: see {@link ITestDependencyFile} for what it must hold. */
export interface ITestDependencyDigest {
  readonly files: readonly ITestDependencyFile[];
}

/**
 * What the selection IS. `id` is {@link computeSelectionId} over the other
 * identity fields and the commands' unexpanded templates; `createdAt` is
 * volatile and not part of the id.
 */
export interface ITestSelection {
  readonly id: string;
  /** ISO-8601 timestamp. Volatile. */
  readonly createdAt: string;
  /** Real path of the workspace root the selection was made in. */
  readonly workspaceRoot: string;
  /** The graph generation id the analysis read. */
  readonly generation: string;
  readonly specs: readonly ITestSelectionSpec[];
  readonly dependencyDigest: ITestDependencyDigest;
}

/**
 * One run of a selection's commands. A rerun is a NEW attempt; the commands of
 * an attempt are run once. `dir` is {@link attemptDirectory}.
 */
export interface ITestAttempt {
  /** Random, distinct from the selection id. */
  readonly id: string;
  /** ISO-8601 timestamp; a report that started before it is refused. */
  readonly createdAt: string;
  /** Absolute: `<workspaceRoot>/.sharkcraft/reports/tests/<selectionId>/<attemptId>/`. */
  readonly dir: string;
}

/**
 * One printed command and the report it writes: THE test-command type. `renderTestCommands`
 * produces it from a local `testCommands` template; `tests confirm` reads the fields it
 * judges by (see the comments) and ignores the rest. Nothing here has been run.
 */
export interface ITestCommand {
  /** Position in the printed list, `0, 1, 2, …` in print order; names the report `<index>.json`. */
  readonly index: number;
  readonly project: string;
  /** Absolute directory the command runs in. */
  readonly cwd: string;
  /** The argv with the report path expanded. */
  readonly argv: readonly string[];
  /** The same command for a POSIX shell: `cd <cwd> && <argv quoted>`. */
  readonly display: string;
  readonly displayShell: WorkspaceDisplayShell;
  readonly scope: TestCommandScope;
  /**
   * Workspace-relative spec paths this command must run. For a `project`-scope command this is
   * the whole selection the command stands for, never a shortened list.
   */
  readonly expectedSpecs: readonly string[];
  /** The `id` of the `testCommands` template it came from. */
  readonly templateId: string;
  /** The argv with `{report}` left unexpanded (part of the selection id). Equal to `argv` when the template writes no `{report}`. */
  readonly template: readonly string[];
  /** Absolute: {@link attemptReportPath}, assigned to every command (an unconfirmable one writes nothing there). */
  readonly report: string;
  /** Always `not-checked`: a template's program is not looked up. */
  readonly binary: WorkspaceBinaryCheck.NotChecked;
  /** False when the template writes no `{report}` (or the runner cannot write a Vitest/Jest JSON report): the selection is NOT VERIFIED. */
  readonly confirmable: boolean;
  /** Why a command is not confirmable. */
  readonly unconfirmableReason?: string;
}

/**
 * The slice of a `tests impact` result `tests confirm` reads. `verdict` is the
 * analysis verdict (`pass` | `not-verified` | ...): anything but `pass` makes the
 * selection result NOT VERIFIED.
 */
export interface ITestSelectionDocument {
  readonly verdict: string;
  /** The analysis completeness (`status`), part of the selection id. */
  readonly completeness?: { readonly status: string };
  readonly selection: ITestSelection;
  readonly attempt: ITestAttempt;
  readonly commands: readonly ITestCommand[];
}

export const TEST_REPORT_PLACEHOLDER = '{report}';

/** What goes into the selection id for one command: everything but the report path. */
export interface ITestCommandIdentity {
  readonly index: number;
  readonly project: string;
  readonly cwd: string;
  /** The argv as printed (report path expanded); the id writes the report path back as `{report}`. */
  readonly argv: readonly string[];
  /** The assigned report path, replaced by `{report}` inside `argv` for the id. */
  readonly report: string;
  readonly expectedSpecs: readonly string[];
  /** The template argv, `{report}` unexpanded. */
  readonly template: readonly string[];
  readonly confirmable: boolean;
}

export interface ISelectionIdentityInput {
  readonly workspaceRoot: string;
  readonly generation: string;
  /** The document's analysis verdict. */
  readonly verdict: string;
  /** The document's completeness status, when it has one. */
  readonly completenessStatus?: string | null;
  readonly specs: readonly ITestSelectionSpec[];
  readonly dependencyFiles: readonly ITestDependencyFile[];
  readonly commands: readonly ITestCommandIdentity[];
}

/** JSON with object keys sorted at every level: the canonical form hashed. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

function byPath<T extends { readonly path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** An argv with the report path written back as `{report}`. */
export function unexpandReportArgv(argv: readonly string[], report: string): string[] {
  return argv.map((a) => (report.length > 0 ? a.split(report).join(TEST_REPORT_PLACEHOLDER) : a));
}

/**
 * The canonical payload of the selection id (plan 21.4): the workspace root,
 * the generation, the analysis verdict and completeness status, the specs
 * (sorted by path) with their SHA-1, the dependency digest (sorted by path)
 * and, per command in index order, its project, cwd, argv with the report path
 * written back as `{report}`, expected specs (sorted), template and
 * confirmable flag. Excluded: the report paths, the attempt and timestamps,
 * which derive from the id or vary per call, so the identity is not circular.
 */
export function selectionIdPayload(input: ISelectionIdentityInput): string {
  return canonicalJson({
    workspaceRoot: input.workspaceRoot,
    generation: input.generation,
    verdict: input.verdict,
    completenessStatus: input.completenessStatus ?? null,
    specs: [...input.specs].sort(byPath).map((s) => ({ path: s.path, sha1: s.sha1 })),
    dependencyDigest: [...input.dependencyFiles].sort(byPath).map((f) => ({ path: f.path, sha1: f.sha1 })),
    commands: [...input.commands]
      .sort((a, b) => a.index - b.index)
      .map((c) => ({
        index: c.index,
        project: c.project,
        cwd: c.cwd,
        argv: unexpandReportArgv(c.argv, c.report),
        expectedSpecs: [...c.expectedSpecs].sort(),
        template: [...c.template],
        confirmable: c.confirmable,
      })),
  });
}

/** The selection id: SHA-256 (hex) of {@link selectionIdPayload}. */
export function computeSelectionId(input: ISelectionIdentityInput): string {
  return createHash('sha256').update(selectionIdPayload(input)).digest('hex');
}

/** The directory an attempt's commands write into. Computes a path; creates nothing. */
export function attemptDirectory(workspaceRoot: string, selectionId: string, attemptId: string): string {
  return nodePath.join(workspaceRoot, '.sharkcraft', 'reports', 'tests', selectionId, attemptId) + nodePath.sep;
}

/** The report path assigned to command `index` of an attempt. Computes a path; creates nothing. */
export function attemptReportPath(attemptDir: string, commandIndex: number): string {
  return nodePath.join(attemptDir, `${commandIndex}.json`);
}
