import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PackageManager } from '@shrkcrft/workspace';
import { renderPosixCommand } from '@shrkcrft/shared';
import { buildWorkspaceCommand } from './build-workspace-command.ts';
import { effectivePackageManager } from './effective-package-manager.ts';
import type { ICiToolchain } from './i-ci-toolchain.ts';
import type { IWorkspaceCommand } from './i-workspace-command.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import type { CiToolchainResult } from './ci-toolchain-result.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';

/** Bun reads a text `bun.lock` from 1.2 on; the older binary `bun.lockb` needs only 1.x. */
const DEFAULT_BUN_VERSION_TEXT_LOCKFILE = '1.2.0';
const DEFAULT_BUN_VERSION = '1.1.0';
const DEFAULT_NODE_VERSION = '22';

/** `argv` as the line a CI step runs: CI starts in the repository root, so no `cd`. */
function line(command: IWorkspaceCommand): string {
  return renderPosixCommand(command.argv);
}

/**
 * The toolchain a generated CI file runs on, for THIS repository: its package
 * manager's frozen install, and the way it runs `shrk` (the `shrk` binary in
 * `node_modules/.bin`, else the repository's own `shrk` script). Every command
 * comes from `buildWorkspaceCommand`. A repository whose manager is ambiguous,
 * or one that cannot run `shrk` at all, gets no toolchain and the reason.
 *
 * Runtime setup per manager: Bun uses `setup-bun` / the `oven/bun` image; the
 * others use Node (`setup-node` / the `node` image), and pnpm / Yarn are
 * enabled through corepack when `package.json` pins them, else installed
 * globally. pnpm and Yarn output is construction-tested only
 * (`docs/workspace-commands.md`).
 */
export function buildCiToolchain(
  ws: IWorkspaceCommandContext,
  options: { readonly bunVersion?: string; readonly nodeVersion?: string } = {},
): CiToolchainResult {
  const manager = effectivePackageManager(ws);
  const install = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Install, frozen: true });
  if (!install.ok) return { ok: false, reason: install.refusal.reason };
  if (manager === undefined) return { ok: false, reason: 'no package manager could be determined' };

  const binary = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Binary, name: 'shrk' });
  const shrkScript = binary.ok ? undefined : buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Script, name: 'shrk' });
  if (!binary.ok && !shrkScript?.ok) {
    return {
      ok: false,
      reason: `CI cannot run shrk here: ${binary.refusal.reason}, and package.json has no "shrk" script`,
    };
  }
  const shrkBase = line((binary.ok ? binary : (shrkScript as { ok: true; command: IWorkspaceCommand })).command);
  // npm hands arguments to a script only after `--`.
  const dashDash = !binary.ok && manager === PackageManager.Npm ? ' --' : '';
  const shrk = (args: string): string => `${shrkBase}${dashDash} ${args}`;

  const nothingToRun: string[] = [];
  const scriptOf = (name: string, args: readonly string[] = []): string | undefined => {
    const r = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Script, name, args });
    return r.ok ? line(r.command) : undefined;
  };
  const compat = buildWorkspaceCommand(ws, { kind: WorkspaceCommandKind.Script, name: 'compat:node' });
  if (!compat.ok) nothingToRun.push(`compat:node: nothing to run — ${compat.refusal.reason}`);

  // A pinned `packageManager: bun@x` wins; otherwise the default is read from the
  // detected lockfile (a text `bun.lock` needs 1.2 or later).
  // The detector exposes only a plain semantic version (repository content).
  const pinnedBun = manager === PackageManager.Bun ? ws.packageManager?.version : undefined;
  // An explicit option is written into CI files too: a plain version only.
  if (options.bunVersion !== undefined && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.bunVersion)) {
    return { ok: false, reason: `the Bun version ${JSON.stringify(options.bunVersion)} is not a plain version (x.y.z)` };
  }
  if (options.nodeVersion !== undefined && !/^\d+(?:\.\d+){0,2}$/.test(options.nodeVersion)) {
    return { ok: false, reason: `the Node version ${JSON.stringify(options.nodeVersion)} is not a plain version` };
  }
  const bunVersion =
    options.bunVersion ??
    pinnedBun ??
    (existsSync(join(ws.projectRoot, 'bun.lock')) ? DEFAULT_BUN_VERSION_TEXT_LOCKFILE : DEFAULT_BUN_VERSION);
  const node = options.nodeVersion ?? DEFAULT_NODE_VERSION;
  const pinned = ws.packageManager?.version !== undefined;
  const common = {
    manager,
    install: line(install.command),
    shrk,
    script: scriptOf,
    nothingToRun,
  };

  if (manager === PackageManager.Bun) {
    const toolchain: ICiToolchain = {
      ...common,
      image: `oven/bun:${bunVersion}`,
      githubSetup: ['      - uses: oven-sh/setup-bun@v1', `        with: { bun-version: '${bunVersion}' }`],
      azureSetup: [
        `          - script: curl -fsSL https://bun.sh/install | bash -s "bun-v${bunVersion}"`,
        '            displayName: Install Bun',
        '          - script: echo "##vso[task.prependpath]$HOME/.bun/bin"',
        '            displayName: Put Bun on PATH',
      ],
      prepare: [],
    };
    return { ok: true, toolchain };
  }

  const prepare =
    manager === PackageManager.Npm
      ? []
      : [pinned ? 'corepack enable' : `npm install --global ${manager}`];
  const toolchain: ICiToolchain = {
    ...common,
    image: `node:${node}`,
    githubSetup: ['      - uses: actions/setup-node@v4', `        with: { node-version: '${node}' }`],
    azureSetup: [
      '          - task: NodeTool@0',
      '            inputs:',
      `              versionSpec: '${node}.x'`,
      '            displayName: Install Node',
    ],
    prepare,
  };
  return { ok: true, toolchain };
}
