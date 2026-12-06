import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import { resolveWorkspaceGates } from './resolve-workspace-gates.ts';
import { WorkspaceGate } from './workspace-gate.ts';

/**
 * A function that answers "what does THIS repository run for the `test` /
 * `typecheck` gate?" — its `display` string, or `undefined` when it has no such
 * script. Packages below `inspector` in the dependency order (the impact
 * engine) cannot import the builder; their callers inject this instead, as the
 * freshness divergence is injected into `runDoctor`.
 */
export function createGateCommandResolver(
  workspaceOrRoot: IWorkspaceCommandContext | string,
): (gate: 'test' | 'typecheck') => string | undefined {
  const ws =
    typeof workspaceOrRoot === 'string' ? inspectWorkspaceSync({ startDir: workspaceOrRoot }) : workspaceOrRoot;
  return (gate) =>
    resolveWorkspaceGates(ws, [gate === 'test' ? WorkspaceGate.Test : WorkspaceGate.Typecheck]).displays[0];
}
