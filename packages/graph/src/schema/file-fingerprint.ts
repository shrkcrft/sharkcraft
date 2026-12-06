/**
 * Per-file fingerprint used for incremental indexing and freshness.
 *
 * A file is trusted as unchanged only when its modification time, change time
 * (both in nanoseconds), size and inode all equal the stored ones; otherwise
 * its SHA-1 decides (`isFingerprintStatTrusted` in the store). Every write
 * through the filesystem moves the change time and no unprivileged process can
 * set it back, so a same-size edit with a restored modification time is still
 * seen. The nanosecond and inode fields are decimal strings: they exceed the
 * safe integer range of a JSON number.
 */
export interface IFileFingerprint {
  /** Project-relative path. */
  path: string;
  /** Modification time, whole ms since epoch (display; the trust rule reads `mtimeNs`). */
  mtime: number;
  /** Modification time, ns since epoch, decimal string. */
  mtimeNs: string;
  /** Change time (inode change), ns since epoch, decimal string. */
  ctimeNs: string;
  /** Inode number, decimal string. */
  ino: string;
  /** SHA-1 of file contents, hex. */
  sha1: string;
  /** File size in bytes. */
  sizeBytes: number;
  /** Resolved language tag, e.g. 'typescript' | 'javascript'. */
  language: string;
  /** Node id this file owns in the graph. */
  nodeId: string;
}
