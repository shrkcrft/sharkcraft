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

/** A selected spec file and the SHA-1 of its content when the selection was made. */
export interface ITestSelectionSpec {
  /** Workspace-relative, forward slashes. */
  readonly path: string;
  readonly sha1: string;
}

/** A file in the forward import closure of the selected specs, with its stored SHA-1. */
export interface ITestDependencyFile {
  /** Workspace-relative, forward slashes. */
  readonly path: string;
  readonly sha1: string;
}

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

/** One printed command and the report it writes. */
export interface ITestCommand {
  readonly index: number;
  readonly project: string;
  readonly cwd: string;
  /** The argv with the report path expanded. */
  readonly argv: readonly string[];
  /** Workspace-relative spec paths this command must run. */
  readonly expectedSpecs: readonly string[];
  /** The argv with `{report}` left unexpanded (part of the selection id). */
  readonly template: readonly string[];
  /** Absolute: {@link attemptReportPath}. */
  readonly report: string;
  /** False when the runner cannot write a Vitest/Jest JSON report: the selection is NOT VERIFIED. */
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
  readonly selection: ITestSelection;
  readonly attempt: ITestAttempt;
  readonly commands: readonly ITestCommand[];
}

export const TEST_REPORT_PLACEHOLDER = '{report}';

/** What goes into the selection id for one command. */
export interface ITestCommandTemplateIdentity {
  readonly index: number;
  /** The template argv, `{report}` unexpanded. */
  readonly template: readonly string[];
}

export interface ISelectionIdentityInput {
  readonly workspaceRoot: string;
  readonly generation: string;
  readonly specs: readonly ITestSelectionSpec[];
  readonly dependencyFiles: readonly ITestDependencyFile[];
  readonly commands: readonly ITestCommandTemplateIdentity[];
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

/**
 * The canonical payload of the selection id (plan 21.4): the workspace root,
 * the generation, the specs (sorted by path) with their SHA-1, the dependency
 * digest (sorted by path) and each command's template argv, `{report}`
 * unexpanded, in index order. Report paths, timestamps and every other derived
 * field are excluded, so the identity is not circular.
 */
export function selectionIdPayload(input: ISelectionIdentityInput): string {
  return canonicalJson({
    workspaceRoot: input.workspaceRoot,
    generation: input.generation,
    specs: [...input.specs].sort(byPath).map((s) => ({ path: s.path, sha1: s.sha1 })),
    dependencyDigest: [...input.dependencyFiles].sort(byPath).map((f) => ({ path: f.path, sha1: f.sha1 })),
    commands: [...input.commands]
      .sort((a, b) => a.index - b.index)
      .map((c) => ({ index: c.index, template: [...c.template] })),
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
