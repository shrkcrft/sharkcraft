import { existsSync } from 'node:fs';
import * as nodePath from 'node:path';
import { PackageManager, readPackageJson } from '@shrkcrft/workspace';
import { escapeUnsafeTextChars, hasUnsafeTextChar, renderPosixCommand } from '@shrkcrft/shared';
import { ambiguousPackageManagerReason } from './ambiguous-package-manager-reason.ts';
import { effectivePackageManager, hasPackageManagerEvidence } from './effective-package-manager.ts';
import type { IWorkspaceCommand } from './i-workspace-command.ts';
import type { IWorkspaceCommandContext } from './i-workspace-command-context.ts';
import type { IWorkspaceCommandRequest } from './i-workspace-command-request.ts';
import { UNVERIFIED_BINARY_MARK } from './unverified-binary-mark.ts';
import { WorkspaceBinaryCheck } from './workspace-binary-check.ts';
import { WorkspaceCommandKind } from './workspace-command-kind.ts';
import { WorkspaceCommandRefusalCode } from './workspace-command-refusal-code.ts';
import type { WorkspaceCommandResult } from './workspace-command-result.ts';
import { WorkspaceDisplayShell } from './workspace-display-shell.ts';

function refuse(code: WorkspaceCommandRefusalCode, reason: string): WorkspaceCommandResult {
  return { ok: false, refusal: { code, reason } };
}

/**
 * THE builder of commands for the target workspace. Every command SharkCraft
 * prints for a repository other than itself comes from here, so a command it
 * prints is one that repository's manager can run.
 *
 * Given the detector's result and a request, it either returns
 * `{ cwd, argv, display, displayShell: 'posix' }` or the reason it returned
 * nothing. It never runs anything and never invents a command:
 *
 * - a script must be in the `package.json` it would run from;
 * - a binary must be in `node_modules/.bin`, looking from the command's cwd up
 *   to the workspace root (under Yarn Plug'n'Play there is no such directory:
 *   the command is returned with `binary: "unverified"`);
 * - several lockfiles and no `packageManager` field → no command, and why.
 *
 * What each manager runs (the support-level table is in `docs/workspace-commands.md`):
 *
 * | manager | script + args | binary | member script |
 * |---|---|---|---|
 * | npm  | `npm run S -- ARGS` | `npm exec --no -- B ARGS` | `npm run S --workspace=N -- ARGS` |
 * | pnpm | `pnpm run S ARGS` | `pnpm exec B ARGS` | `pnpm --filter=N run S ARGS` |
 * | yarn | `yarn run S ARGS` | `yarn exec B ARGS` | `yarn workspace N run S ARGS` |
 * | bun  | `bun run S ARGS` | `bun x B ARGS` | `bun run --filter N S ARGS` |
 *
 * `display` is `cd <cwd> && <argv quoted for a POSIX shell>`; on another shell
 * use `argv` and `cwd`.
 */
export function buildWorkspaceCommand(
  ws: IWorkspaceCommandContext,
  request: IWorkspaceCommandRequest,
): WorkspaceCommandResult {
  const manager = effectivePackageManager(ws);
  if (manager === undefined) {
    return refuse(
      WorkspaceCommandRefusalCode.AmbiguousPackageManager,
      ambiguousPackageManagerReason(ws),
    );
  }

  const root = nodePath.resolve(ws.projectRoot);
  const pathArgs: string[] = [];
  for (const p of request.paths ?? []) {
    if (/[\r\n]/.test(p)) {
      return refuse(
        WorkspaceCommandRefusalCode.PathHasNewline,
        `a path argument contains a newline (${JSON.stringify(p)}): it cannot be put on a command line safely`,
      );
    }
    // A path that stands alone and starts with `-` would read as an option.
    pathArgs.push(p.startsWith('-') ? `./${p}` : p);
  }
  const rest = [...(request.args ?? []), ...pathArgs];

  switch (request.kind) {
    case WorkspaceCommandKind.Install:
      if (!hasPackageManagerEvidence(ws)) {
        return refuse(
          WorkspaceCommandRefusalCode.NoPackageManagerEvidence,
          'no lockfile or packageManager field: the repository does not say which package manager installs its dependencies',
        );
      }
      return finish(root, installArgv(manager, root, request.frozen === true, ws));
    case WorkspaceCommandKind.Script:
      return buildScript(ws, manager, root, request, rest);
    case WorkspaceCommandKind.Binary:
      return buildBinary(ws, manager, root, request, rest);
    default:
      return refuse(WorkspaceCommandRefusalCode.InvalidRequest, 'unknown request kind');
  }
}

/**
 * A package name as npm writes it: an optional `@scope/`, then lower-case
 * letters, digits, `-`, `.`, `_`, `~`, not starting with `.` or `_` (and, so
 * that it can never read as an option, not with `-`). Legacy upper-case names
 * are admitted: they add no character that means anything to a manager or a
 * shell. A name ending in `.` is refused: pnpm reads `name...` as "and its
 * dependencies" and would widen the selection.
 */
const PACKAGE_NAME = /^(?:@[A-Za-z0-9~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~][A-Za-z0-9._~-]*$/;

function isSafePackageName(name: string): boolean {
  return PACKAGE_NAME.test(name) && !name.endsWith('.') && !name.includes('..');
}

function finish(cwd: string, argv: readonly string[], binary?: WorkspaceBinaryCheck): WorkspaceCommandResult {
  // EVERY element, not only paths: a name or argument read from the repository
  // must not be able to start a second line in the printed text.
  // The one unsafe-text class (`@shrkcrft/shared`): controls, separators, every bidi control, invisible characters.
  const bad = [cwd, ...argv].find((e) => hasUnsafeTextChar(e));
  if (bad !== undefined) {
    return refuse(
      WorkspaceCommandRefusalCode.PathHasNewline,
      `an element of the command contains a newline or control character (${escapeUnsafeTextChars(JSON.stringify(bad))})`,
    );
  }
  const command: IWorkspaceCommand = {
    cwd,
    argv,
    // An unverified binary is printed marked, never suppressed (AD-10′). The mark is
    // a shell comment, so the line still runs as printed.
    display: `cd ${renderPosixCommand([cwd])} && ${renderPosixCommand(argv)}${
      binary === WorkspaceBinaryCheck.Unverified ? UNVERIFIED_BINARY_MARK : ''
    }`,
    displayShell: WorkspaceDisplayShell.Posix,
    ...(binary ? { binary } : {}),
  };
  return { ok: true, command };
}

function installArgv(
  manager: PackageManager,
  root: string,
  frozen: boolean,
  ws: IWorkspaceCommandContext,
): string[] {
  switch (manager) {
    case PackageManager.Pnpm:
      return frozen ? ['pnpm', 'install', '--frozen-lockfile'] : ['pnpm', 'install'];
    case PackageManager.Yarn: {
      if (!frozen) return ['yarn', 'install'];
      const major = Number.parseInt(ws.packageManager?.version ?? '', 10);
      const berry = major >= 2 || existsSync(nodePath.join(root, '.yarnrc.yml'));
      return ['yarn', 'install', berry ? '--immutable' : '--frozen-lockfile'];
    }
    case PackageManager.Bun:
      return frozen ? ['bun', 'install', '--frozen-lockfile'] : ['bun', 'install'];
    default:
      return frozen ? ['npm', 'ci'] : ['npm', 'install'];
  }
}

function buildScript(
  ws: IWorkspaceCommandContext,
  manager: PackageManager,
  root: string,
  request: IWorkspaceCommandRequest,
  rest: readonly string[],
): WorkspaceCommandResult {
  const script = request.name;
  if (!script) return refuse(WorkspaceCommandRefusalCode.InvalidRequest, 'a script request names no script');
  if (script.startsWith('-')) {
    return refuse(WorkspaceCommandRefusalCode.UnsafeName, `"${script}" starts with "-": a script name is never an option`);
  }

  if (request.member === undefined) {
    if (!hasOwn(ws.scripts ?? {}, script)) {
      return refuse(
        WorkspaceCommandRefusalCode.ScriptMissing,
        `package.json has no "${script}" script`,
      );
    }
    return finish(root, scriptArgv(manager, script, rest));
  }

  const memberDir = memberDirectory(root, request.member);
  if (!memberDir) {
    return refuse(
      WorkspaceCommandRefusalCode.InvalidRequest,
      `workspace member "${request.member}" is outside the workspace root`,
    );
  }
  const pkg = readPackageJson(memberDir);
  const name = pkg.ok ? pkg.value?.name : undefined;
  if (!pkg.ok || !pkg.value || !name) {
    return refuse(
      WorkspaceCommandRefusalCode.MemberUnusable,
      `workspace member "${request.member}" has no readable package.json with a "name": the manager cannot select it`,
    );
  }
  if (!isSafePackageName(name)) {
    return refuse(
      WorkspaceCommandRefusalCode.UnsafeName,
      `workspace member "${request.member}" is named ${JSON.stringify(name)}, which is not a valid package name: the manager cannot select it safely`,
    );
  }
  if (!hasOwn(pkg.value.scripts ?? {}, script)) {
    return refuse(
      WorkspaceCommandRefusalCode.ScriptMissing,
      `${name} (${request.member}) has no "${script}" script`,
    );
  }
  return finish(root, memberScriptArgv(manager, name, script, rest));
}

function scriptArgv(manager: PackageManager, script: string, rest: readonly string[]): string[] {
  switch (manager) {
    case PackageManager.Pnpm:
      return ['pnpm', 'run', script, ...rest];
    case PackageManager.Yarn:
      return ['yarn', 'run', script, ...rest];
    case PackageManager.Bun:
      return ['bun', 'run', script, ...rest];
    default:
      return ['npm', 'run', script, ...(rest.length > 0 ? ['--', ...rest] : [])];
  }
}

function memberScriptArgv(
  manager: PackageManager,
  name: string,
  script: string,
  rest: readonly string[],
): string[] {
  switch (manager) {
    case PackageManager.Pnpm:
      return ['pnpm', `--filter=${name}`, 'run', script, ...rest];
    case PackageManager.Yarn:
      return ['yarn', 'workspace', name, 'run', script, ...rest];
    case PackageManager.Bun:
      return ['bun', 'run', '--filter', name, script, ...rest];
    default:
      return ['npm', 'run', script, `--workspace=${name}`, ...(rest.length > 0 ? ['--', ...rest] : [])];
  }
}

function buildBinary(
  ws: IWorkspaceCommandContext,
  manager: PackageManager,
  root: string,
  request: IWorkspaceCommandRequest,
  rest: readonly string[],
): WorkspaceCommandResult {
  const bin = request.name;
  if (!bin || bin.includes('/') || bin.includes('\\') || bin.startsWith('-') || bin === '.' || bin === '..') {
    return refuse(
      WorkspaceCommandRefusalCode.InvalidRequest,
      `"${bin ?? ''}" is not a bare binary name`,
    );
  }
  let cwd = root;
  if (request.member !== undefined) {
    const dir = memberDirectory(root, request.member);
    if (!dir) {
      return refuse(
        WorkspaceCommandRefusalCode.InvalidRequest,
        `workspace member "${request.member}" is outside the workspace root`,
      );
    }
    cwd = dir;
  }

  const check = checkBinary(manager, cwd, root, bin);
  if (check === undefined) {
    return refuse(
      WorkspaceCommandRefusalCode.BinaryMissing,
      `"${bin}" is not in node_modules/.bin (looked from ${nodePath.relative(root, cwd) || '.'} up to the workspace root)`,
    );
  }
  return finish(cwd, binaryArgv(manager, bin, rest), check);
}

function binaryArgv(manager: PackageManager, bin: string, rest: readonly string[]): string[] {
  switch (manager) {
    case PackageManager.Pnpm:
      return ['pnpm', 'exec', bin, ...rest];
    case PackageManager.Yarn:
      return ['yarn', 'exec', bin, ...rest];
    case PackageManager.Bun:
      return ['bun', 'x', bin, ...rest];
    default:
      return ['npm', 'exec', '--no', '--', bin, ...rest];
  }
}

/** Walk `cwd` → `root`: `Verified` when `.bin/<bin>` exists; `Unverified` under Yarn PnP; else undefined. */
function checkBinary(
  manager: PackageManager,
  cwd: string,
  root: string,
  bin: string,
): WorkspaceBinaryCheck | undefined {
  let pnp = false;
  let dir = cwd;
  for (;;) {
    if (existsSync(nodePath.join(dir, 'node_modules', '.bin', bin))) return WorkspaceBinaryCheck.Verified;
    if (existsSync(nodePath.join(dir, '.pnp.cjs')) || existsSync(nodePath.join(dir, '.pnp.js'))) pnp = true;
    if (dir === root) break;
    const parent = nodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return manager === PackageManager.Yarn && pnp ? WorkspaceBinaryCheck.Unverified : undefined;
}

function memberDirectory(root: string, member: string): string | undefined {
  const dir = nodePath.resolve(root, member);
  const rel = nodePath.relative(root, dir);
  if (rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) return undefined;
  return dir;
}

function hasOwn(scripts: Readonly<Record<string, string>>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(scripts, name);
}
