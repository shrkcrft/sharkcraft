import { randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as nodePath from 'node:path';
import {
  graphPointerName,
  type IGraphGenerationPointer,
  listGraphPointers,
  readCurrentGraphGeneration,
  readGraphPointer,
} from '@shrkcrft/core';
import {
  currentProcessIdentity,
  type IProcessIdentity,
  ProcessLiveness,
  processLiveness,
} from './process-identity.ts';

/**
 * One published generation of the code graph: the pointer sequence that
 * published it and the immutable directory that holds it.
 */
export type IGenerationRef = IGraphGenerationPointer;

/** A generation being built: registered under `building/<id>/` with its writer's identity. */
export interface IGenerationWriter {
  id: string;
  /** Where the content is written until publication (`building/<id>/`). */
  dir: string;
  owner: IWriterRecord;
}

export interface IWriterRecord extends IProcessIdentity {
  command: string;
  createdAt: string;
}

export enum PublishOutcome {
  /** The pointer `base + 1` was created by this writer: the generation is current. */
  Published = 'published',
  /** Another writer published the successor of `base` first; nothing was published. */
  Superseded = 'superseded',
}

export interface IPublishResult {
  outcome: PublishOutcome;
  ref?: IGenerationRef;
}

const POINTERS = 'pointers';
const GENERATIONS = 'generations';
const BUILDING = 'building';
const OWNER_FILE = 'owner.json';
const POINTER_TMP = 'pointer.tmp';
/** Pointers kept by pruning: the current publication and the two before it. */
const RETAINED_POINTERS = 3;
/** The store layout before alpha.33 (one in-place directory). Never read; removed at publication. */
const OLD_LAYOUT_ENTRIES = ['meta.json', 'files.json', 'nodes', 'edges'];

type FaultHook = (step: string) => void;
let faultHook: FaultHook | undefined;

/**
 * Test seam: called at each persistence step of a writer (`registered`,
 * `renamed`, `pointer-written`, `linked`, `sealed`, `prune-listed`), so a test
 * can kill the process between any two steps.
 */
export function _setGenerationFaultHookForTests(hook: FaultHook | undefined): void {
  faultHook = hook;
}

function step(name: string): void {
  faultHook?.(name);
}

const pad = graphPointerName;

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

/**
 * Immutable generations behind sequence-numbered pointers
 * (`.sharkcraft/graph/`):
 *
 *   pointers/<n>            `{ seq, generation }`; the highest n is current
 *   generations/<id>/       a published generation, never modified
 *   building/<id>/          a generation being written, with `owner.json`
 *
 * Publication is the arbiter. A writer that started from pointer n creates
 * `pointers/<n+1>` with an exclusive hard link: exactly one writer publishes
 * each successor, the pointer's content is complete when it appears, and a
 * writer that loses discards its work. No clock orders anything.
 *
 * A registered writer (an `owner.json` under `building/` or in an unsealed
 * generation) blocks pointer pruning, so the successor it will try to link can
 * never have been created and pruned in between: a delayed writer cannot reuse
 * a sequence. Pruning removes only generations no retained pointer names and
 * whose writer is proven dead or that were sealed after publication.
 */
export class GenerationStore {
  readonly pointersDir: string;
  readonly generationsDir: string;
  readonly buildingDir: string;

  constructor(public readonly storeDir: string) {
    this.pointersDir = nodePath.join(storeDir, POINTERS);
    this.generationsDir = nodePath.join(storeDir, GENERATIONS);
    this.buildingDir = nodePath.join(storeDir, BUILDING);
  }

  /** The published sequence numbers, ascending. */
  listPointers(): number[] {
    return listGraphPointers(this.storeDir);
  }

  /** The generation pointer `seq` names, or undefined when that pointer does not exist. */
  readPointer(seq: number): IGenerationRef | undefined {
    return readGraphPointer(this.storeDir, seq);
  }

  /** The current generation: the one the highest pointer names (`readCurrentGraphGeneration`). */
  current(): IGenerationRef | undefined {
    return readCurrentGraphGeneration(this.storeDir);
  }

  /**
   * The publication before `ref` (pointer `ref.seq - 1`), when it is still
   * retained. Never "the second-newest directory": an abandoned build is not a
   * publication.
   */
  previous(ref: IGenerationRef): IGenerationRef | undefined {
    if (ref.seq <= 1) return undefined;
    const prev = this.readPointer(ref.seq - 1);
    return prev && existsSync(prev.dir) ? prev : undefined;
  }

  /**
   * Register a writer: `building/<id>/owner.json` is written before the
   * writer reads the pointer it will build on (see {@link confirmBase}).
   */
  beginGeneration(command: string): IGenerationWriter {
    const id = `${Date.now().toString(36)}-${process.pid}-${randomBytes(6).toString('hex')}`;
    const dir = nodePath.join(this.buildingDir, id);
    mkdirSync(dir, { recursive: true });
    const owner: IWriterRecord = { ...currentProcessIdentity(), command, createdAt: new Date().toISOString() };
    const tmp = nodePath.join(dir, `${OWNER_FILE}.tmp`);
    writeFileSync(tmp, JSON.stringify(owner));
    renameSync(tmp, nodePath.join(dir, OWNER_FILE));
    step('registered');
    return { id, dir, owner };
  }

  /**
   * True when the current pointer is still `base` (both undefined = no index).
   * Called after registration: a writer whose base has moved would only lose
   * the publication race, so it stops early.
   */
  confirmBase(base: IGenerationRef | undefined): boolean {
    const cur = this.current();
    if (cur === undefined || base === undefined) return cur === base;
    return cur.seq === base.seq && cur.id === base.id;
  }

  /**
   * Publish a fully written generation as the successor of `base`: move it to
   * `generations/<id>/`, then link `pointers/<base+1>` exclusively. On a lost
   * race nothing is published and the generation goes back to `building/`
   * (still registered): the caller abandons it, or — for a full build, which
   * does not depend on its base — publishes it again on the new current
   * pointer.
   */
  publish(writer: IGenerationWriter, base: IGenerationRef | undefined): IPublishResult {
    mkdirSync(this.generationsDir, { recursive: true });
    mkdirSync(this.pointersDir, { recursive: true });
    const target = nodePath.join(this.generationsDir, writer.id);
    renameSync(writer.dir, target);
    step('renamed');
    const seq = (base?.seq ?? 0) + 1;
    const tmp = nodePath.join(target, POINTER_TMP);
    writeFileSync(tmp, JSON.stringify({ seq, generation: writer.id, publishedAt: new Date().toISOString() }));
    step('pointer-written');
    try {
      linkSync(tmp, nodePath.join(this.pointersDir, pad(seq)));
    } catch (err) {
      rmSync(tmp, { force: true });
      renameSync(target, writer.dir);
      if (isErrno(err, 'EEXIST')) return { outcome: PublishOutcome.Superseded };
      throw err;
    }
    step('linked');
    unlinkSync(tmp);
    unlinkSync(nodePath.join(target, OWNER_FILE));
    step('sealed');
    return { outcome: PublishOutcome.Published, ref: { seq, id: writer.id, dir: target } };
  }

  /** Remove an unpublished generation (an abandoned or failed build). */
  abandon(writer: IGenerationWriter): void {
    rmSync(writer.dir, { recursive: true, force: true });
    rmSync(nodePath.join(this.generationsDir, writer.id), { recursive: true, force: true });
  }

  /**
   * Remove what no reader or writer can still need. The listings are ordered
   * so that a concurrent publication is never removed:
   *
   *  1. generations, with their owner state — a generation sealed before this
   *     listing was linked before it, so the pointer listing below names it;
   *  2. pointers — the latest {@link RETAINED_POINTERS} are kept;
   *  3. writers — any other registered writer not proven dead blocks pointer
   *     pruning (a writer registered after step 2 reads a base at least as new
   *     as every pointer listed, so nothing it can link was pruned).
   *
   * A `building/` directory is removed only when its writer is proven dead,
   * never because of its age. The pre-alpha.33 layout is removed once a
   * pointer exists.
   */
  prune(selfId?: string): void {
    const generations = this.listOwnedEntries(this.generationsDir);
    step('prune-listed');
    const seqs = this.listPointers();
    const retainedSeqs = seqs.slice(-RETAINED_POINTERS);
    const retainedIds = new Set<string>();
    for (const seq of retainedSeqs) {
      try {
        const ref = this.readPointer(seq);
        if (ref) retainedIds.add(ref.id);
      } catch {
        // A malformed retained pointer keeps nothing extra; its generation is
        // still protected below if a writer owns it.
      }
    }
    const writers = [
      ...this.listOwnedEntries(this.buildingDir),
      ...this.listOwnedEntries(this.generationsDir).filter((g) => g.owner !== null || g.ownerUnreadable),
    ].filter((w) => w.id !== selfId);
    const otherLiveWriter = writers.some((w) => entryLiveness(w) !== ProcessLiveness.Dead);

    for (const g of generations) {
      if (g.id === selfId || retainedIds.has(g.id)) continue;
      if (g.owner !== null || g.ownerUnreadable) {
        if (entryLiveness(g) === ProcessLiveness.Dead) this.removeDir(this.generationsDir, g.id);
        continue;
      }
      this.removeDir(this.generationsDir, g.id);
    }
    for (const b of this.listOwnedEntries(this.buildingDir)) {
      if (b.id === selfId) continue;
      if (entryLiveness(b) === ProcessLiveness.Dead) this.removeDir(this.buildingDir, b.id);
    }
    if (!otherLiveWriter) {
      for (const seq of seqs) {
        if (retainedSeqs.includes(seq)) continue;
        rmSync(nodePath.join(this.pointersDir, pad(seq)), { force: true });
      }
    }
    if (seqs.length > 0) {
      for (const entry of OLD_LAYOUT_ENTRIES) {
        rmSync(nodePath.join(this.storeDir, entry), { recursive: true, force: true });
      }
    }
  }

  private removeDir(parent: string, id: string): void {
    if (!/^[\w.-]+$/.test(id)) return;
    rmSync(nodePath.join(parent, id), { recursive: true, force: true });
  }

  private listOwnedEntries(parent: string): IOwnedEntry[] {
    let names: string[];
    try {
      names = readdirSync(parent);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return [];
      throw err;
    }
    const out: IOwnedEntry[] = [];
    for (const id of names) {
      if (!/^[\w.-]+$/.test(id)) continue;
      const ownerPath = nodePath.join(parent, id, OWNER_FILE);
      let owner: IWriterRecord | null = null;
      let ownerUnreadable = false;
      try {
        owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as IWriterRecord;
      } catch (err) {
        // ENOENT: sealed (generations) or killed before its record was renamed
        // into place (building) — then the id's pid decides.
        if (!isErrno(err, 'ENOENT')) ownerUnreadable = true;
      }
      out.push({ id, owner, ownerUnreadable });
    }
    return out;
  }
}

interface IOwnedEntry {
  id: string;
  owner: IWriterRecord | null;
  ownerUnreadable: boolean;
}

/**
 * Liveness of whoever wrote an entry. With no readable record, the pid in the
 * entry's id is checked: a building directory whose writer died before its
 * record was in place is dead only when that pid is not running at all.
 */
function entryLiveness(e: IOwnedEntry): ProcessLiveness {
  if (e.owner !== null) return processLiveness(e.owner);
  const pid = Number(e.id.split('-')[1]);
  if (!Number.isInteger(pid) || pid <= 0) return ProcessLiveness.Unknown;
  try {
    process.kill(pid, 0);
    return ProcessLiveness.Unknown;
  } catch (err) {
    return isErrno(err, 'ESRCH') ? ProcessLiveness.Dead : ProcessLiveness.Unknown;
  }
}
