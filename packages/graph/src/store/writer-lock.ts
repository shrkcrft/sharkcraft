import { randomBytes } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as nodePath from 'node:path';
import {
  currentProcessIdentity,
  type IProcessIdentity,
  ProcessLiveness,
  processLiveness,
} from './process-identity.ts';

const LOCK_FILE = 'writer.lock';
const POLL_MS = 100;
const UNREADABLE_LOCK_GRACE_MS = 60_000;

function lockAgeMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

interface ILockRecord extends IProcessIdentity {
  nonce: string;
  command: string;
  createdAt: string;
}

/** A held writer lock. */
export interface IWriterLock {
  readonly nonce: string;
  release(): void;
}

export enum LockAcquireOutcome {
  Acquired = 'acquired',
  /** A live (or unprovable) owner held the lock until the deadline. */
  TimedOut = 'timed-out',
}

export interface ILockAcquireResult {
  outcome: LockAcquireOutcome;
  lock?: IWriterLock;
  /** The owner that held it, when the wait timed out. */
  heldBy?: ILockRecord;
}

/**
 * Advisory writer lock (`.sharkcraft/graph/writer.lock`). It only avoids
 * duplicate work: correctness never rests on it, because publication is an
 * exclusive pointer link (`GenerationStore.publish`). If a race ever lets two
 * writers run, one publishes and the other discards its build.
 *
 * The lock record is written to a temporary file and hard-linked into place,
 * so a lock is complete or absent. A dead owner's lock (pid gone, or reused
 * with another start time) is moved aside under a unique name; if what was
 * moved turns out not to be the dead record (another writer took the lock in
 * between), it is linked back when the name is free. An owner whose start time
 * cannot be read counts as alive: the waiter times out, nothing is broken.
 */
export function acquireWriterLock(
  storeDir: string,
  command: string,
  deadlineMs: number,
): ILockAcquireResult {
  mkdirSync(storeDir, { recursive: true });
  const lockPath = nodePath.join(storeDir, LOCK_FILE);
  const record: ILockRecord = {
    ...currentProcessIdentity(),
    nonce: randomBytes(8).toString('hex'),
    command,
    createdAt: new Date().toISOString(),
  };
  const tmp = nodePath.join(storeDir, `${LOCK_FILE}.tmp-${process.pid}-${record.nonce}`);
  writeFileSync(tmp, JSON.stringify(record));
  try {
    for (;;) {
      try {
        linkSync(tmp, lockPath);
        return { outcome: LockAcquireOutcome.Acquired, lock: heldLock(lockPath, record.nonce) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const holder = readRecord(lockPath);
      if (holder !== undefined && processLiveness(holder) === ProcessLiveness.Dead) {
        moveDeadLockAside(storeDir, lockPath, holder);
        continue;
      }
      // A lock is linked from a complete record, so an unreadable one is damage,
      // not a writer: past a grace period it is moved aside like a dead one.
      if (holder === undefined && lockAgeMs(lockPath) > UNREADABLE_LOCK_GRACE_MS) {
        moveDeadLockAside(storeDir, lockPath, undefined);
        continue;
      }
      if (Date.now() >= deadlineMs) {
        return { outcome: LockAcquireOutcome.TimedOut, ...(holder ? { heldBy: holder } : {}) };
      }
      sleepSync(Math.min(POLL_MS, Math.max(1, deadlineMs - Date.now())));
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

function heldLock(lockPath: string, nonce: string): IWriterLock {
  let released = false;
  return {
    nonce,
    release(): void {
      if (released) return;
      released = true;
      // Remove only our own record: if it was (wrongly) moved aside and
      // replaced, the new owner's lock stays.
      if (readRecord(lockPath)?.nonce === nonce) rmSync(lockPath, { force: true });
    },
  };
}

function moveDeadLockAside(storeDir: string, lockPath: string, dead: ILockRecord | undefined): void {
  // The mover's pid is in the name: a leftover is removed only once it exited.
  const aside = nodePath.join(storeDir, `${LOCK_FILE}.dead-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    renameSync(lockPath, aside);
  } catch {
    return; // Someone else moved it already.
  }
  const moved = readRecord(aside);
  if (moved !== undefined && moved.nonce !== dead?.nonce) {
    // We moved a live lock taken after our check: put it back if the name is free.
    try {
      linkSync(aside, lockPath);
    } catch {
      // A third writer holds the lock now; the publication link keeps the
      // store consistent even if two writers proceed.
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    // Already gone.
  }
}

function readRecord(path: string): ILockRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(path, 'utf8')) as ILockRecord;
    return typeof r.nonce === 'string' && typeof r.pid === 'number' ? r : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove lock leftovers of killed processes: a temporary record (killed
 * before or after its link) whose pid is not running, and moved-aside records.
 */
export function removeLockLeftovers(storeDir: string): void {
  let names: string[];
  try {
    names = readdirSync(storeDir);
  } catch {
    return;
  }
  for (const name of names) {
    const tmp = /^writer\.lock\.tmp-(\d+)-[0-9a-f]+$/.exec(name);
    if (tmp) {
      if (!pidRunning(Number(tmp[1]))) rmSync(nodePath.join(storeDir, name), { force: true });
      continue;
    }
    const dead = /^writer\.lock\.dead-(\d+)-[0-9a-f]+$/.exec(name);
    if (dead && !pidRunning(Number(dead[1]))) rmSync(nodePath.join(storeDir, name), { force: true });
  }
}

function pidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Block the thread for `ms` (the graph builders are synchronous). */
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}
