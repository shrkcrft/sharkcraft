import { spawnSync } from 'node:child_process';

/**
 * Who a store writer is: its pid AND the process start time the operating
 * system reports for it. A pid alone is not an identity — pids are reused — so
 * a record whose pid now belongs to a process with another start time is a
 * dead writer's record.
 */
export interface IProcessIdentity {
  pid: number;
  /** `ps -o lstart=` for the pid, or null when it could not be read. */
  startTime: string | null;
}

/** What can be proven about a recorded writer. */
export enum ProcessLiveness {
  /** The pid is running with the recorded start time. */
  Alive = 'alive',
  /** The pid is not running, or runs with another start time (reused pid). */
  Dead = 'dead',
  /** Nothing can be proven (start time unreadable): treated as alive, never removed. */
  Unknown = 'unknown',
}

type StartTimeReader = (pid: number) => string | null | 'absent';

let startTimeReader: StartTimeReader = readStartTimeWithPs;
let ownIdentity: IProcessIdentity | undefined;

/** The current process's identity (computed once). */
export function currentProcessIdentity(): IProcessIdentity {
  if (ownIdentity === undefined || ownIdentity.pid !== process.pid) {
    const st = startTimeReader(process.pid);
    ownIdentity = { pid: process.pid, startTime: typeof st === 'string' && st !== 'absent' ? st : null };
  }
  return ownIdentity;
}

/**
 * Prove a recorded writer dead or alive. Only `Dead` permits removing what it
 * left behind; an unreadable start time is `Unknown`, which every caller treats
 * as alive (a waiter times out instead of breaking anything).
 */
export function processLiveness(id: IProcessIdentity): ProcessLiveness {
  if (!Number.isInteger(id.pid) || id.pid <= 0) return ProcessLiveness.Unknown;
  if (!pidExists(id.pid)) return ProcessLiveness.Dead;
  const now = startTimeReader(id.pid);
  // The pid exists (signal 0 reached it) but `ps` could not show it (another
  // pid namespace, a hidden /proc, a `ps` without `lstart`): nothing is proven.
  if (now === 'absent' || now === null || id.startTime === null) return ProcessLiveness.Unknown;
  return now === id.startTime ? ProcessLiveness.Alive : ProcessLiveness.Dead;
}

/** Test seam: replace how start times are read (an unreadable one returns null). */
export function _setStartTimeReaderForTests(reader: StartTimeReader | undefined): void {
  startTimeReader = reader ?? readStartTimeWithPs;
  ownIdentity = undefined;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readStartTimeWithPs(pid: number): string | null | 'absent' {
  let res;
  try {
    // Fixed locale and time zone: the start time must read the same in every
    // process that compares it (a CLI, an MCP server, CI), whatever its env.
    res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    });
  } catch {
    return null;
  }
  if (res.error) return null;
  const out = (res.stdout ?? '').trim();
  if (out.length > 0) return out.replace(/\s+/g, ' ');
  // ps ran and listed nothing for the pid: it is not running.
  return res.status === 1 ? 'absent' : null;
}
