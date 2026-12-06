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

  if (pkg?.packageManager) {
    const [name, version] = pkg.packageManager.split('@');
    evidence.push(`packageManager field: ${pkg.packageManager}`);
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
