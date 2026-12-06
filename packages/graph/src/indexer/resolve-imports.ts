import { existsSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  loadTsconfigPaths,
  resolveAliasCandidates,
  type ITsconfigPathsMap,
} from '@shrkcrft/boundaries';
import type { IWorkspacePackage } from './detect-workspace.ts';

// Source extensions the graph resolves to a real file node. The trailing
// single-file-component formats (Vue SFCs, Svelte, Astro) resolve by their
// exact on-disk path — they carry no `JS_TO_TS_EXTS` rewrite, so an
// `import './Button.svelte'` whose file exists is a real dependency edge, not
// an unresolved reference.
const PROBE_EXTS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.astro',
];

/**
 * Extensions for non-code assets a TS/JS file can legitimately import
 * (CSS modules, JSON, images, fonts, wasm). The graph only indexes source
 * files, so these never resolve to a file node — but an asset that EXISTS
 * on disk is NOT an unresolved import (the bundler handles it), whereas a
 * missing one still is a real broken reference.
 */
const NON_CODE_ASSET_EXTS = new Set([
  '.css', '.scss', '.sass', '.less', '.styl',
  '.json', '.json5',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.wasm',
]);

export enum ImportResolution {
  Relative = 'relative',
  Alias = 'alias',
  Workspace = 'workspace',
  External = 'external',
  Asset = 'asset',
  Unresolved = 'unresolved',
}

export interface IResolvedImport {
  /** Project-relative path to the target file, POSIX, when resolved. */
  targetPath?: string;
  kind: ImportResolution;
  /** Specifier as it appeared in source. */
  specifier: string;
}

export interface IImportResolverContext {
  projectRoot: string;
  workspacePackages: readonly IWorkspacePackage[];
  tsconfigPaths: ITsconfigPathsMap;
}

export function createImportResolverContext(
  projectRoot: string,
  workspacePackages: readonly IWorkspacePackage[],
): IImportResolverContext {
  return {
    projectRoot,
    workspacePackages,
    tsconfigPaths: loadTsconfigPaths(projectRoot),
  };
}

/**
 * Resolve an import specifier to a project-relative file path.
 *
 * Resolution order (cheapest first):
 *   1. Relative (`./` or `../`) against the source file's directory.
 *   2. tsconfig path aliases.
 *   3. Workspace package name (exact match or `<pkg>/<sub>`).
 *   4. External — left unresolved with `ImportResolution.External`.
 *
 * `fromAbsPath` is the absolute path of the importing file; needed for
 * relative resolution.
 */
export function resolveImport(
  specifier: string,
  fromAbsPath: string,
  ctx: IImportResolverContext,
): IResolvedImport {
  if (specifier.startsWith('.')) {
    const dir = nodePath.dirname(fromAbsPath);
    const abs = nodePath.resolve(dir, specifier);
    const ext = nodePath.extname(specifier).toLowerCase();
    if (NON_CODE_ASSET_EXTS.has(ext)) {
      // Existing asset → resolved-enough (not counted as unresolved); a
      // missing asset stays Unresolved so a real broken reference is caught.
      if (existsSafe(abs) && isFile(abs)) {
        return { specifier, kind: ImportResolution.Asset };
      }
      return { specifier, kind: ImportResolution.Unresolved };
    }
    const probe = probeCandidate(abs);
    if (probe) {
      return {
        specifier,
        targetPath: toProjectRel(ctx.projectRoot, probe),
        kind: ImportResolution.Relative,
      };
    }
    return { specifier, kind: ImportResolution.Unresolved };
  }

  const aliasCandidates = resolveAliasCandidates(specifier, ctx.tsconfigPaths);
  for (const cand of aliasCandidates) {
    const abs = nodePath.resolve(ctx.projectRoot, cand);
    const probe = probeCandidate(abs);
    if (probe) {
      return {
        specifier,
        targetPath: toProjectRel(ctx.projectRoot, probe),
        kind: ImportResolution.Alias,
      };
    }
  }

  const ws = findWorkspacePackage(specifier, ctx.workspacePackages);
  if (ws) {
    const probe = resolveWorkspaceTarget(specifier, ws, ctx.projectRoot);
    if (probe) {
      return {
        specifier,
        targetPath: toProjectRel(ctx.projectRoot, probe),
        kind: ImportResolution.Workspace,
      };
    }
  }

  return { specifier, kind: ImportResolution.External };
}

/**
 * The file whose existence decides an asset import (`./x.json`, `./a.css`):
 * the relative specifier joined to the importer's directory, project-relative
 * and POSIX — or undefined when the specifier is not a relative asset import.
 * Assets are not graph sources, so these paths are recorded with each
 * generation (`assetProbes`) and re-checked by freshness.
 */
export function assetProbePath(specifier: string, importerRel: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  if (!NON_CODE_ASSET_EXTS.has(nodePath.extname(specifier).toLowerCase())) return undefined;
  const joined = nodePath.posix.normalize(nodePath.posix.join(nodePath.posix.dirname(importerRel), specifier));
  return joined.startsWith('../') || joined === '..' ? undefined : joined;
}

/**
 * The base paths the resolver probes for `specifier` imported from
 * `fromAbsPath` (absolute): the joined relative path, every tsconfig alias
 * expansion, or the workspace package's entry, `src` directory or subpath.
 * {@link resolveImport} turns each base into candidates (the literal file, the
 * TypeScript source of a `.js` specifier, each extension, a declaration file,
 * a directory index); {@link probeBasesOf} inverts that. Together they tell
 * which imports an added or deleted file can change, without re-parsing.
 */
export function requestedBases(
  specifier: string,
  fromAbsPath: string,
  ctx: IImportResolverContext,
): string[] {
  if (specifier.startsWith('.')) return [nodePath.resolve(nodePath.dirname(fromAbsPath), specifier)];
  const out = resolveAliasCandidates(specifier, ctx.tsconfigPaths).map((c) => nodePath.resolve(ctx.projectRoot, c));
  const ws = findWorkspacePackage(specifier, ctx.workspacePackages);
  if (ws) {
    if (specifier === ws.name) {
      if (ws.entry) out.push(nodePath.resolve(ctx.projectRoot, ws.entry));
      out.push(nodePath.resolve(ctx.projectRoot, ws.dir, 'src'));
    } else {
      out.push(nodePath.resolve(ctx.projectRoot, ws.dir, specifier.slice(ws.name.length + 1)));
    }
  }
  return out;
}

/**
 * Every base whose probe can test the file `absPath`: the path itself, the
 * path without each probed extension (or `.d.ts`), the JavaScript-specifier
 * forms a TypeScript file answers for, and the directory a file named
 * `index.<ext>` makes importable. An import whose requested base is in this
 * set may resolve differently once `absPath` appears or disappears.
 */
export function probeBasesOf(absPath: string): string[] {
  const out = new Set<string>([absPath]);
  const lower = absPath.toLowerCase();
  for (const e of [...PROBE_EXTS, DECL_EXT]) {
    if (lower.endsWith(e)) out.add(absPath.slice(0, -e.length));
  }
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    for (const t of [...tsExts, DECL_EXT]) {
      if (lower.endsWith(t)) out.add(absPath.slice(0, -t.length) + jsExt);
    }
  }
  const base = nodePath.basename(absPath).toLowerCase();
  for (const e of [...PROBE_EXTS, DECL_EXT]) {
    if (base === `index${e}`) out.add(nodePath.dirname(absPath));
  }
  return [...out];
}

/**
 * TS NodeNext / ESM resolution requires import specifiers to carry a JS-family
 * extension even though the file on disk is TypeScript (`import './x.js'` →
 * `x.ts`). Map each JS extension to the TS source extension(s) the compiler
 * would have emitted it from. Without this, every `.js`-suffixed relative import
 * in a NodeNext project is a false "unresolved import" — the single biggest
 * source of under-counted graph dependents.
 */
const JS_TO_TS_EXTS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/**
 * The declaration extension. It cannot live in `PROBE_EXTS` because
 * `extname('x.d.ts') === '.ts'` (so the `includes(ext)` literal-path guard would
 * never match it), and it must always be tried LAST — a real implementation file
 * wins over a declaration. But a declaration-only module (a hand-authored
 * `.d.ts` with no sibling impl) is still a resolvable graph target, not an
 * unresolved import, so it is appended as the final candidate everywhere.
 */
const DECL_EXT = '.d.ts';

function probeCandidate(absPathNoExt: string): string | undefined {
  // If the path already has a known extension and exists, return it.
  const ext = nodePath.extname(absPathNoExt);
  if (PROBE_EXTS.includes(ext)) {
    // A real file on disk at the literal path wins (a genuine `.js` next to no
    // `.ts`, an asset, etc.).
    if (existsSafe(absPathNoExt) && isFile(absPathNoExt)) {
      return absPathNoExt;
    }
    // NodeNext: rewrite the JS-family extension to its TS source extension and
    // probe those (then a declaration-only sibling) before giving up.
    const tsExts = JS_TO_TS_EXTS[ext];
    if (tsExts) {
      const base = absPathNoExt.slice(0, -ext.length);
      for (const e of tsExts) {
        const cand = base + e;
        if (existsSafe(cand) && isFile(cand)) return cand;
      }
      const dts = base + DECL_EXT;
      if (existsSafe(dts) && isFile(dts)) return dts;
    }
  }
  // Try appending each known extension (extensionless specifier), then `.d.ts`.
  for (const e of [...PROBE_EXTS, DECL_EXT]) {
    const cand = absPathNoExt + e;
    if (existsSafe(cand) && isFile(cand)) return cand;
  }
  // Try as a directory with index.<ext> (then index.d.ts).
  if (existsSafe(absPathNoExt) && isDir(absPathNoExt)) {
    for (const e of [...PROBE_EXTS, DECL_EXT]) {
      const cand = nodePath.join(absPathNoExt, `index${e}`);
      if (existsSafe(cand) && isFile(cand)) return cand;
    }
  }
  return undefined;
}

function findWorkspacePackage(
  specifier: string,
  packages: readonly IWorkspacePackage[],
): IWorkspacePackage | undefined {
  for (const p of packages) {
    if (specifier === p.name) return p;
    if (specifier.startsWith(p.name + '/')) return p;
  }
  return undefined;
}

function resolveWorkspaceTarget(
  specifier: string,
  pkg: IWorkspacePackage,
  projectRoot: string,
): string | undefined {
  // Exact match → resolve via package entry, falling back to src/index.<ext>.
  if (specifier === pkg.name) {
    if (pkg.entry) {
      const cand = nodePath.resolve(projectRoot, pkg.entry);
      if (existsSafe(cand) && isFile(cand)) return cand;
      // Some packages list ./dist/index.js as main; for source-time graphs
      // we'd rather hit the src/. Try that next.
    }
    const srcIndex = nodePath.resolve(projectRoot, pkg.dir, 'src');
    return probeCandidate(srcIndex);
  }
  // Subpath: `<pkg>/foo/bar`.
  const sub = specifier.slice(pkg.name.length + 1);
  return probeCandidate(nodePath.resolve(projectRoot, pkg.dir, sub));
}

/**
 * The file a bare `import … from '<pkg.name>'` resolves to (project-relative,
 * POSIX) — or `undefined` when nothing resolves.
 *
 * This is NOT a second resolver: it is exactly {@link resolveWorkspaceTarget},
 * the function every consumer's bare workspace import already goes through
 * (package.json entry when that file exists, else a `src/index.*` probe). So
 * the root a public-surface walk starts from and the file the consumer edges
 * point at agree by construction.
 */
export function resolvePackageEntryFile(
  pkg: IWorkspacePackage,
  projectRoot: string,
): string | undefined {
  const abs = resolveWorkspaceTarget(pkg.name, pkg, projectRoot);
  return abs ? toProjectRel(projectRoot, abs) : undefined;
}

function existsSafe(p: string): boolean {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}
function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function toProjectRel(projectRoot: string, abs: string): string {
  return nodePath.relative(projectRoot, abs).split(nodePath.sep).join('/');
}
