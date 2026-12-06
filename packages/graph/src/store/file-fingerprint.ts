import { createHash } from 'node:crypto';
import { type BigIntStats, readFileSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { IFileFingerprint } from '../schema/file-fingerprint.ts';

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs']);

function languageOf(absPath: string): string {
  const ext = nodePath.extname(absPath).toLowerCase();
  if (TS_EXTS.has(ext)) return 'typescript';
  if (JS_EXTS.has(ext)) return 'javascript';
  if (ext === '.vue') return 'vue';
  if (ext === '.svelte') return 'svelte';
  if (ext === '.astro') return 'astro';
  if (ext === '.py') return 'python';
  if (ext === '.go') return 'go';
  if (ext === '.java') return 'java';
  if (ext === '.rs') return 'rust';
  if (ext === '.kt' || ext === '.kts') return 'kotlin';
  if (ext === '.rb') return 'ruby';
  if (ext === '.cs' || ext === '.csx') return 'csharp';
  if (ext === '.ex' || ext === '.exs') return 'elixir';
  if (ext === '.php') return 'php';
  if (ext === '.dart') return 'dart';
  if (ext === '.swift') return 'swift';
  if (ext === '.graphql' || ext === '.gql') return 'graphql';
  return 'unknown';
}

/** A file's content read once, with the stat taken BEFORE the read. */
export interface IReadSourceFile {
  fingerprint: IFileFingerprint;
  /** The bytes the fingerprint's SHA-1 was computed from, as UTF-8 text. */
  text: string;
}

/**
 * Stat, then read, a file once: the fingerprint's SHA-1 and the returned text
 * are the same bytes, and the stored stat is never newer than those bytes. A
 * write after the stat moves the change time, so the next freshness check
 * hashes the file and sees any difference from what was extracted. Every
 * builder reads source through this, so what is fingerprinted is what is
 * extracted.
 */
export function readSourceFile(absPath: string, projectRoot: string): IReadSourceFile {
  const st = statSync(absPath, { bigint: true });
  const buf = readFileSync(absPath);
  return {
    fingerprint: fingerprintFromStat(buf, absPath, projectRoot, st),
    text: buf.toString('utf8'),
  };
}

/** Compute a fingerprint for a file (stat, then one read). */
export function fingerprintFile(absPath: string, projectRoot: string): IFileFingerprint {
  return readSourceFile(absPath, projectRoot).fingerprint;
}

function fingerprintFromStat(
  buf: Buffer,
  absPath: string,
  projectRoot: string,
  st: BigIntStats,
): IFileFingerprint {
  const sha1 = createHash('sha1').update(buf).digest('hex');
  const rel = nodePath.relative(projectRoot, absPath).split(nodePath.sep).join('/');
  return {
    path: rel,
    mtime: Number(st.mtimeMs),
    mtimeNs: st.mtimeNs.toString(),
    ctimeNs: st.ctimeNs.toString(),
    ino: st.ino.toString(),
    sha1,
    sizeBytes: Number(st.size),
    language: languageOf(absPath),
    nodeId: `file:${rel}`,
  };
}

const RACY_WINDOW_MS = 2000;

/**
 * THE trust rule: a stored fingerprint describes the file on disk without
 * reading it only when modification time, change time (ns), size and inode all
 * match. Anything else — a touched file, a replaced file (new inode), a
 * same-size edit whose modification time was set back (the change time still
 * moved) — must be hashed. A fingerprint written before these fields existed
 * is never trusted.
 */
export function isFingerprintStatTrusted(st: BigIntStats, fp: IFileFingerprint, indexedAtMs?: number): boolean {
  // Racily clean (as git calls it): a file modified within the filesystem's
  // clock tick of when the index was written can be rewritten with the same
  // size and stat values; such a file is always hashed. 2 s covers the
  // coarsest common timestamp granularity.
  if (indexedAtMs !== undefined && fp.mtime >= indexedAtMs - RACY_WINDOW_MS) return false;
  return (
    typeof fp.ctimeNs === 'string' &&
    st.mtimeNs.toString() === fp.mtimeNs &&
    st.ctimeNs.toString() === fp.ctimeNs &&
    st.ino.toString() === fp.ino &&
    Number(st.size) === fp.sizeBytes
  );
}

/** SHA-1 of a file's current content, or undefined when it cannot be read. */
export function sha1OfFile(absPath: string): string | undefined {
  try {
    return createHash('sha1').update(readFileSync(absPath)).digest('hex');
  } catch {
    return undefined;
  }
}
