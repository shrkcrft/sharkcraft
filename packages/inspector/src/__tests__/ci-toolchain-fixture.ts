import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import { buildCiToolchain } from '../build-ci-toolchain.ts';
import type { ICiToolchain } from '../i-ci-toolchain.ts';

/**
 * A repository fixture on disk: a lockfile of `manager`, `package.json` with
 * the given scripts, and (when `shrkBin`) a `shrk` binary in node_modules/.bin.
 */
export function makeRepoFixture(
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun',
  options: { scripts?: Record<string, string>; shrkBin?: boolean; files?: Record<string, string> } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), `shrk-fixture-${manager}-`));
  const lock: Record<string, string> = {
    npm: 'package-lock.json',
    pnpm: 'pnpm-lock.yaml',
    yarn: 'yarn.lock',
    bun: 'bun.lock',
  };
  writeFileSync(join(root, lock[manager]!), manager === 'npm' ? '{}' : '');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, scripts: options.scripts ?? { test: 'true' } }),
  );
  if (options.shrkBin !== false) {
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.bin', 'shrk'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(root, 'node_modules', '.bin', 'shrk'), 0o755);
  }
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

/** The CI toolchain of a fixture repository; throws when none can be built. */
export function fixtureToolchain(
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm',
  options: { scripts?: Record<string, string> } = {},
): ICiToolchain {
  const root = makeRepoFixture(manager, options);
  const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
  if (!r.ok) throw new Error(r.reason);
  return r.toolchain;
}
