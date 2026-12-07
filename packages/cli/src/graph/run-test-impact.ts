import {
  createTestImpactGraphSource,
  detectGraphFreshness,
  GraphIndexState,
  isGraphDeadlineExceeded,
} from '@shrkcrft/graph';
import {
  analyzeTestImpact,
  buildTestImpactSelection,
  testSelectionWorkspaceRoot,
  type ISharkcraftInspection,
  type ITestImpact,
  type ITestImpactGraphSource,
  type ITestImpactIndex,
  type TestImpactIndexState,
} from '@shrkcrft/inspector';
import type { ParsedArgs } from '../command-registry.ts';
import { openGraphForRead, readDeadline } from './graph-read-context.ts';

export interface IRunTestImpactOptions {
  /** The verb name recorded with a refresh (`tests impact`, `impact tests`). */
  verb: string;
  /** Add the confirmable selection, the attempt and the commands (`tests impact`); the other verbs do not need them. */
  selection?: boolean;
}

/**
 * THE way a CLI verb gets a v2 test-impact result: the graph is opened through
 * the one read path (refreshed within the read budget unless `--no-refresh`),
 * the analysis is tied to the generation that read verified, and a missing or
 * corrupt index becomes a result with that index state, not a stack trace.
 */
export function runTestImpact(
  args: ParsedArgs,
  cwd: string,
  inspection: ISharkcraftInspection,
  files: readonly string[],
  options: IRunTestImpactOptions,
): ITestImpact {
  let unusable: ITestImpactIndex | undefined;
  let read: ReturnType<typeof openGraphForRead>;
  try {
    read = openGraphForRead(args, cwd, false, options.verb, (state, message) => {
      unusable = { state, behind: 0, lastIndexedAt: null, reason: message };
    });
  } catch (err) {
    // A store this build cannot read (another schema, a failed load) is a state, never a stack trace.
    unusable = { state: 'corrupt', behind: 0, lastIndexedAt: null, reason: (err as Error).message };
    read = undefined;
  }
  const withSelection = (impact: ITestImpact, graph: ITestImpactGraphSource | undefined): ITestImpact =>
    options.selection === true
      ? buildTestImpactSelection(impact, { inspection, graph, workspaceRoot: testSelectionWorkspaceRoot(cwd) })
      : impact;
  if (!read) {
    return withSelection(
      analyzeTestImpact(inspection, {
        files,
        index: unusable ?? { state: 'missing', behind: 0, lastIndexedAt: null },
      }),
      undefined,
    );
  }
  const readDeadlineOnce = readDeadline();
  const snapshot = read.api.snapshot();
  const state = indexStateOf(String(read.index.state));
  const index: ITestImpactIndex = {
    state,
    behind: read.index.behind,
    lastIndexedAt: snapshot.manifest.lastIndexedAt ?? null,
    ...(read.index.reason ? { reason: read.index.reason } : {}),
  };
  // A read that answered from an index behind the tree starts from what was
  // behind (the first observation); a current one starts from nothing.
  let baseline: ReturnType<typeof detectGraphFreshness> | undefined;
  if (state !== 'current' && state !== 'refreshed') {
    try {
      baseline = detectGraphFreshness(cwd, { ...(snapshot.generation ? { generation: snapshot.generation } : {}), deadline: readDeadlineOnce });
    } catch (err) {
      if (!isGraphDeadlineExceeded(err)) throw err;
    }
  }
  const source = createTestImpactGraphSource({
    projectRoot: cwd,
    api: read.api,
    index,
    deadline: readDeadlineOnce,
    ...(baseline ? { baseline } : {}),
  });
  return withSelection(analyzeTestImpact(inspection, { files, graph: source }), source);
}

function indexStateOf(state: string): TestImpactIndexState {
  switch (state) {
    case GraphIndexState.Current:
      return 'current';
    case GraphIndexState.Refreshed:
    case GraphIndexState.Rebuilt:
      return 'refreshed';
    case GraphIndexState.RefreshTimedOut:
      return 'refresh-timed-out';
    case GraphIndexState.LockTimeout:
      return 'lock-timeout';
    case GraphIndexState.Missing:
      return 'missing';
    case GraphIndexState.Corrupt:
      return 'corrupt';
    default:
      return 'stale';
  }
}
