import { existsSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IPackageJson } from './package-json-reader.ts';

export enum PackageManager {
  Bun = 'bun',
  Pnpm = 'pnpm',
  Yarn = 'yarn',
  Npm = 'npm',
  Unknown = 'unknown',
}

export interface IPackageManagerInfo {
  manager: PackageManager;
  version?: string;
  evidence: string[];
  /**
   * Set only when several managers' lockfiles are present and the
   * `packageManager` field names none: the managers those lockfiles belong
   * to. `manager` is then `unknown`.
   */
  ambiguous?: readonly PackageManager[];
}

export function detectPackageManager(projectRoot: string, pkg: IPackageJson | null): IPackageManagerInfo {
  const evidence: string[] = [];

  // The field is repository content: only a string is read, and its version
  // only when it is a plain semantic version (corepack's `+sha…` integrity
  // suffix stripped) — consumers interpolate it into CI files.
  const field: unknown = pkg?.packageManager;
  if (typeof field === 'string' && field.length > 0) {
    const [name, rawVersion] = field.split('@');
    const version = plainVersion(rawVersion);
    evidence.push(`packageManager field: ${/^[A-Za-z0-9@.+-]+$/.test(field) ? field : JSON.stringify(field)}`);
    const manager = (name ?? '').toLowerCase();
    if (manager === 'bun') return { manager: PackageManager.Bun, version, evidence };
    if (manager === 'pnpm') return { manager: PackageManager.Pnpm, version, evidence };
    if (manager === 'yarn') return { manager: PackageManager.Yarn, version, evidence };
    if (manager === 'npm') return { manager: PackageManager.Npm, version, evidence };
  }

  const byLockfile: ReadonlyArray<readonly [string, PackageManager]> = [
    ['bun.lockb', PackageManager.Bun],
    ['bun.lock', PackageManager.Bun],
    ['pnpm-lock.yaml', PackageManager.Pnpm],
    ['yarn.lock', PackageManager.Yarn],
    ['package-lock.json', PackageManager.Npm],
  ];
  const present = byLockfile.filter(([file]) => existsSync(nodePath.join(projectRoot, file)));
  const managers = [...new Set(present.map(([, manager]) => manager))];
  for (const [file] of present) evidence.push(`${file} present`);

  // Two managers' lockfiles and no `packageManager` field: the repository does
  // not say which one it uses. Naming one would invent a command, so the result
  // is `unknown` and carries the candidates.
  if (managers.length > 1) {
    return { manager: PackageManager.Unknown, evidence, ambiguous: managers };
  }
  if (managers.length === 1) return { manager: managers[0]!, evidence };

  return { manager: PackageManager.Unknown, evidence };
}

/** `1.2.3` or `1.2.3-pre.1` (a `+build` suffix dropped); anything else is no version. */
function plainVersion(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.split('+')[0]!;
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) ? v : undefined;
}
