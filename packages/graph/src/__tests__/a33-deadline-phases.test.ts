import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFullIndex } from '../indexer/index-builder.ts';
import { GraphIndexState, GraphRefreshMode, refreshGraphIndex } from '../indexer/graph-refresh.ts';
import { analyzeTestImpact, inspectSharkcraft, type ISharkcraftInspection, type ITestImpact } from '@shrkcrft/inspector';
import { openTestImpactGraphReadOnly } from '../query/test-impact-graph-source.ts';
import { GraphStore } from '../store/graph-store.ts';
import { acquireWriterLock, LockAcquireOutcome } from '../store/writer-lock.ts';

/**
 * alpha.33 V16.1: a deadline that expires inside each interruptible phase of the refresh (section 16.3)
 * ends it with refresh-timed-out, naming the phase, and publishes nothing. No production hook is used: the
 * clock (`Date.now`) is held at the real time up to its k-th reading and at the deadline from then on, and k
 * is swept over every reading a refresh makes, so the deadline falls in front of every check in turn.
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'demo', private: true }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
  'src/c.ts': "import { b } from './b';\nexport const c = b;\n",
  'src/d.ts': "import { c } from './c';\nexport const d = c;\n",
  'src/gone.ts': "import { a } from './a';\nexport const g = a;\n",
};

function write(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

/** An indexed project with a drift: two files modified, one added, one deleted. */
function drifted(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-deadline-phases-'));
  roots.push(root);
  for (const [rel, body] of Object.entries(FILES)) write(root, rel, body);
  buildFullIndex({ projectRoot: root });
  write(root, 'src/a.ts', 'export const a = 2;\nexport const a2 = 3;\n');
  write(root, 'src/c.ts', "import { b } from './b';\nexport const c = b + 1;\n");
  write(root, 'src/e.ts', "import { d } from './d';\nexport const e = d;\n");
  unlinkSync(join(root, 'src/gone.ts'));
  return root;
}

let clockReadings = 0;
const readingsNow = (): number => clockReadings;

/** Run `fn` with Date.now at the real time for its first `k - 1` readings and at `deadline` from the k-th on. */
function withClockExpiringAt<T>(k: number, deadline: number, fn: () => T): { value: T; readings: number } {
  const real = Date.now.bind(Date);
  clockReadings = 0;
  const spy = spyOn(Date, 'now').mockImplementation(() => {
    clockReadings += 1;
    return clockReadings >= k ? deadline : real();
  });
  try {
    return { value: fn(), readings: clockReadings };
  } finally {
    spy.mockRestore();
  }
}

function sweep(mode: GraphRefreshMode): { phases: Set<string>; completedAt: number } {
  const phases = new Set<string>();
  for (let k = 1; k < 5000; k += 1) {
    const root = drifted();
    const store = new GraphStore(root);
    const ref = store.current()!;
    const digest = store.manifestDigest();
    const deadline = Date.now() + 3_600_000;
    const { value: r } = withClockExpiringAt(k, deadline, () =>
      refreshGraphIndex({ projectRoot: root, mode, command: 'test', deadline }),
    );
    if (r.state !== GraphIndexState.RefreshTimedOut) {
      rmSync(root, { recursive: true, force: true });
      return { phases, completedAt: k };
    }
    phases.add(r.reason ?? '(no reason)');
    // Nothing is published, whichever phase the deadline fell in; no half-built generation stays.
    expect(store.current()).toEqual(ref);
    expect(store.manifestDigest()).toBe(digest);
    const building = readdirSync(store.storeDir).includes('building') ? readdirSync(join(store.storeDir, 'building')) : [];
    expect(building).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  }
  throw new Error('the sweep did not reach a refresh that completes');
}

describe('alpha.33 V16.1: a deadline inside each interruptible phase of a refresh', () => {
  test('V16.1: an incremental refresh stops in the freshness walk, load, extraction, apply, stitching, retarget, summaries, write and publish, publishing nothing', () => {
    const { phases, completedAt } = sweep(GraphRefreshMode.Read);
    expect([...phases].sort()).toEqual(
      ['apply', 'extraction', 'freshness walk', 'load', 'publish', 'retarget', 'stitching', 'summaries', 'write'].sort(),
    );
    // The sweep ran past the last reading of a refresh: a completed refresh is what ends it.
    expect(completedAt).toBeGreaterThan(phases.size);
  }, 120_000);

  test('V16.1: a full build stops in the walk, extraction, stitching, write and publish, publishing nothing', () => {
    const { phases, completedAt } = sweep(GraphRefreshMode.Full);
    expect([...phases].sort()).toEqual(['extraction', 'freshness walk', 'publish', 'stitching', 'write'].sort());
    expect(completedAt).toBeGreaterThan(phases.size);
  }, 120_000);

  test('V16.1: waiting for the lock ends at the deadline (lock-timeout), nothing is written', () => {
    const root = drifted();
    const store = new GraphStore(root);
    const ref = store.current()!;
    const held = acquireWriterLock(store.storeDir, 'holder', Date.now() + 60_000);
    expect(held.outcome).toBe(LockAcquireOutcome.Acquired);
    try {
      const t0 = Date.now();
      const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', deadline: t0 + 200 });
      expect(r.state).toBe(GraphIndexState.LockTimeout);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(store.current()).toEqual(ref);
    } finally {
      held.lock!.release();
    }
  });

  test('V16.1: pruning is skipped when the deadline is near and done by the next writer', () => {
    const root = drifted();
    const store = new GraphStore(root);
    const real = Date.now.bind(Date);
    const deadline = real() + 3_600_000;
    // The clock stands 100 ms before the deadline: nothing expires, and less than the prune margin remains.
    const near = (): number[] => {
      const spy = spyOn(Date, 'now').mockImplementation(() => deadline - 100);
      try {
        const out: number[] = [];
        for (let i = 0; i < 5; i += 1) {
          write(root, 'src/a.ts', `export const a = ${10 + i};\n`);
          const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', deadline });
          expect(r.state).toBe(GraphIndexState.Refreshed);
          out.push(readdirSync(store.generations.generationsDir).length);
        }
        return out;
      } finally {
        spy.mockRestore();
      }
    };
    const counts = near();
    // Nothing was pruned while the deadline was near: every generation published is still there.
    expect(counts[counts.length - 1]).toBeGreaterThan(3);
    write(root, 'src/a.ts', 'export const a = 99;\n');
    const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Read, command: 'test', deadline: real() + 3_600_000 });
    expect(r.state).toBe(GraphIndexState.Refreshed);
    // A later writer with time to spare prunes back to the retained generations.
    expect(readdirSync(store.generations.generationsDir).length).toBeLessThanOrEqual(3);
  });
});

/**
 * The analysis of a test impact: the freshness walk that opens the read-only source, then the analysis with
 * its second observation of the tree (the walk, then the imports of what changed). A file is added while the
 * analysis runs so that the observation has a change to resolve.
 */
describe('alpha.33 V16.1: a deadline inside the analysis of a test impact', () => {
  const BUDGET = 3_600_000;

  /** `finishedAt` receives the clock reading the second observation ended on (the last one it made). */
  function analyseWithClock(k: number, inspection: ISharkcraftInspection, root: string, finishedAt?: { reading: number }, addDuring = true): ITestImpact {
    const start = Date.now();
    const { value } = withClockExpiringAt(k, start + BUDGET + 60_000, () => {
      const opened = openTestImpactGraphReadOnly(root, BUDGET);
      if (opened.kind === 'unusable') return analyzeTestImpact(inspection, { files: ['src/b.ts'], index: opened.index });
      const source = opened.source;
      let added = false;
      return analyzeTestImpact(inspection, {
        files: ['src/b.ts'],
        graph: {
          ...source,
          observe(inputs) {
            const first = source.observe(inputs);
            return {
              finish(scope) {
                const o2 = first.finish(scope);
                if (finishedAt) finishedAt.reading = readingsNow();
                return o2;
              },
            };
          },
          closure(roots, options) {
            if (!added) {
              added = true;
              if (addDuring) write(root, 'src/during.ts', "import { d } from './d';\nexport const x = d;\n");
            }
            return source.closure(roots, options);
          },
        },
      });
    });
    return value;
  }

  test('V16.1: a deadline expiring at every reading of the open and the analysis is NOT VERIFIED, never a pass', async () => {
    const outcomes = new Set<string>();
    let completedAt = 0;
    for (let k = 2; k < 5000; k += 1) {
      const root = drifted();
      const inspection = await inspectSharkcraft({ cwd: root });
      const r = analyseWithClock(k, inspection, root);
      const timedOutAt = r.index.state === 'refresh-timed-out' ? 'open' : r.completeness.reasons.some((c) => c.code === 'analysis-timed-out') ? 'observation' : '';
      rmSync(root, { recursive: true, force: true });
      if (timedOutAt === '') {
        // The deadline fell after the last check: the answer is complete, or NOT VERIFIED for another stated reason, never silent.
        completedAt = k;
        break;
      }
      outcomes.add(timedOutAt);
      expect(r.verdict).toBe('not-verified');
    }
    expect(completedAt).toBeGreaterThan(0);
    expect([...outcomes].sort()).toEqual(['observation', 'open']);
  }, 120_000);

  test('V16.1: a deadline expiring right after the second observation walk, at the check before the imports of a changed file, is NOT VERIFIED', async () => {
    // With no file added during the analysis the observation ends with its walk: that is the reading the walk ends on.
    const probe = drifted();
    const walkEnd = { reading: 0 };
    analyseWithClock(Number.MAX_SAFE_INTEGER, await inspectSharkcraft({ cwd: probe }), probe, walkEnd, false);
    rmSync(probe, { recursive: true, force: true });
    expect(walkEnd.reading).toBeGreaterThan(2);

    // A file added during the analysis is one change to resolve: the next reading is the check before its imports.
    const root = drifted();
    const r = analyseWithClock(walkEnd.reading + 1, await inspectSharkcraft({ cwd: root }), root);
    rmSync(root, { recursive: true, force: true });
    expect(r.completeness.reasons.map((c) => c.code)).toContain('analysis-timed-out');
    expect(r.verdict).toBe('not-verified');
  });
});
