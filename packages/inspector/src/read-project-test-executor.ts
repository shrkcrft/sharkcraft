import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { OwningProjectSource, type IOwningProject } from '@shrkcrft/workspace';

/**
 * The executor of a project's test target: `targets.test.executor` of its
 * `project.json` (the Nx name for the program that runs a target, such as
 * `@nx/vitest:test`). `undefined` for a project owned by a `package.json`
 * alone, for a `project.json` that does not parse, and for a `test` target
 * without an `executor` string (a target Nx infers from a plugin, or one
 * written as `command`, names none: the `default` template applies).
 */
export function readProjectTestExecutor(project: IOwningProject): string | undefined {
  if (project.source !== OwningProjectSource.ProjectJson) return undefined;
  try {
    const json = JSON.parse(readFileSync(nodePath.join(project.absoluteRoot, 'project.json'), 'utf8')) as {
      targets?: { test?: { executor?: unknown } };
    };
    const executor = json?.targets?.test?.executor;
    return typeof executor === 'string' && executor.length > 0 ? executor : undefined;
  } catch {
    return undefined;
  }
}
