import { describe, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { buildFullIndex, buildGraphImpactPayload, GraphQueryApi, GraphStore } from '@shrkcrft/graph';
import { analyzeGraphImpact } from '@shrkcrft/impact-engine';
import { BridgeStore } from '@shrkcrft/rule-graph';
import { isSafeGitRevision } from '@shrkcrft/shared';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '@shrkcrft/mcp-server';
import { runGraphImpact } from '../commands/graph-code-subverbs.ts';
import { a33ImpactFixture } from './fixtures/a33-impact-fixture.ts';

/**
 * alpha.33 WP2 (V2.2): the answers of the three reverse closures — CLI `graph
 * impact`, MCP `get_graph_impact`, the impact engine — pinned before they are
 * replaced by the one closure in the graph query API.
 */

async function captureJson(fn: () => Promise<number>): Promise<any> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let buf = '';
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => {
    buf += s;
    return true;
  };
  (process.stderr as unknown as { write: () => boolean }).write = () => true;
  try {
    await fn();
  } finally {
    (process.stdout as unknown as { write: typeof out }).write = out;
    (process.stderr as unknown as { write: typeof err }).write = err;
  }
  return JSON.parse(buf);
}

const ids = (l: ReadonlyArray<{ id: string }>): string[] => l.map((n) => n.id).sort();

async function answers(root: string, target: string) {
  const flags = new Map<string, unknown>([['json', true], ['cwd', root], ['no-refresh', true]]);
  const cli = await captureJson(() => runGraphImpact({ positional: ['impact', target], flags } as never));
  const inspection = await inspectSharkcraft({ cwd: root });
  const tool = ALL_TOOLS.find((t) => t.name === 'get_graph_impact')!;
  const mcp = (await tool.handler({ target }, { cwd: root, inspection } as never)).data as any;
  return {
    cli: { direct: ids(cli.directDependents), transitive: ids(cli.transitiveDependents), totalReached: cli.totalReached },
    mcp: { direct: ids(mcp.directDependents), transitive: ids(mcp.transitiveDependents), totalReached: mcp.totalReached },
  };
}

const P1 = 'file:packages/p1/src/index.ts';
const FILE_CLOSURE = {
  direct: ['file:packages/p2/src/index.ts', 'file:packages/p2/src/sub.ts'],
  transitive: ['file:packages/p3/src/deep.spec.ts', 'file:packages/p3/src/deep.ts', 'file:packages/p3/src/index.ts'],
  totalReached: 5,
};
const SYMBOL_CLOSURE = {
  direct: ['file:packages/p2/src/index.ts'],
  transitive: [
    'file:packages/p2/src/sub.ts',
    'file:packages/p3/src/deep.spec.ts',
    'file:packages/p3/src/deep.ts',
    'file:packages/p3/src/index.ts',
  ],
  totalReached: 5,
};

describe('alpha.33 WP2: the closure answers, pinned before the move (V2.2)', () => {
  test('file, symbol and package anchors through the CLI and MCP', async () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      expect(await answers(root, P1.slice(5))).toEqual({ cli: FILE_CLOSURE, mcp: FILE_CLOSURE });
      expect(await answers(root, 'symbol:packages/p1/src/index.ts#core')).toEqual({ cli: SYMBOL_CLOSURE, mcp: SYMBOL_CLOSURE });
      expect(await answers(root, 'package:@demo/p1')).toEqual({
        cli: { direct: ['package:@demo/p2'], transitive: ['package:@demo/p3'], totalReached: 2 },
        // CHANGED (D9, documented fix): the MCP copy followed importers past
        // depth 1 and stopped a package anchor at its direct dependents
        // (transitive [], totalReached 1); the one closure walks packages.
        mcp: { direct: ['package:@demo/p2'], transitive: ['package:@demo/p3'], totalReached: 2 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the impact engine for a file and a symbol', () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const ref = (l: ReadonlyArray<{ id: string }>): string[] => l.map((r) => r.id).sort();
      const f = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root });
      expect({ direct: ref(f.directDependents), transitive: ref(f.transitiveDependents), likelyTests: ref(f.likelyTests) }).toEqual({
        direct: FILE_CLOSURE.direct,
        transitive: FILE_CLOSURE.transitive,
        likelyTests: ['file:packages/p3/src/deep.spec.ts'],
      });
      const s = analyzeGraphImpact({ kind: 'symbol', symbolId: 'symbol:packages/p1/src/index.ts#core' }, { projectRoot: root });
      // CHANGED (documented fix): the engine walked importers from the symbol
      // node itself, which has none, so a symbol input reached nothing (all
      // three lists were []); it now walks the one closure from the symbol.
      expect({ direct: ref(s.directDependents), transitive: ref(s.transitiveDependents), likelyTests: ref(s.likelyTests) }).toEqual({
        direct: SYMBOL_CLOSURE.direct,
        transitive: SYMBOL_CLOSURE.transitive,
        likelyTests: ['file:packages/p3/src/deep.spec.ts'],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test('V2.1: the CLI, MCP and impact-engine answers are the closure of the graph query API', () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const api = GraphQueryApi.fromStore(root);
      const layers = (id: string) => {
        const c = api.reverseClosure([api.neighbours(id)!.node]);
        return { direct: [...(c.layers[0] ?? [])], transitive: c.layers.slice(1).flat().sort(), totalReached: c.reached.size };
      };
      expect(layers(P1)).toEqual(FILE_CLOSURE);
      expect(layers('symbol:packages/p1/src/index.ts#core')).toEqual(SYMBOL_CLOSURE);
      expect(layers('package:@demo/p1')).toEqual({ direct: ['package:@demo/p2'], transitive: ['package:@demo/p3'], totalReached: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('alpha.33 WP2 review fixes', () => {
  test('MCP: a non-numeric limit or maxDepth takes the default, never an unbounded list', async () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const inspection = await inspectSharkcraft({ cwd: root });
      for (const name of ['get_graph_impact', 'get_graph_impact_analysis']) {
        const tool = ALL_TOOLS.find((t) => t.name === name)!;
        const args = name === 'get_graph_impact' ? { target: P1.slice(5) } : { files: [P1.slice(5)] };
        const r = await tool.handler({ ...args, limit: 'abc', maxDepth: Number.NaN } as never, { cwd: root, inspection } as never);
        const data = r.data as any;
        expect(r.isError ?? false).toBe(false);
        if (name === 'get_graph_impact') {
          expect({ limit: data.limit, maxDepth: data.maxDepth }).toEqual({ limit: 200, maxDepth: 5 });
        }
        expect(data.directDependents.length).toBe(2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the analysis carries true totals and says when maxDepth stopped the walk', () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const capped = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root, limit: 1 });
      expect({ shown: capped.directDependents.length, totalDirect: capped.totalDirect, totalTransitive: capped.totalTransitive }).toEqual({
        shown: 1,
        totalDirect: 2,
        totalTransitive: 3,
      });
      expect(capped.depthLimited).toBe(false);
      const shallow = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root, maxDepth: 1 });
      expect({ depthLimited: shallow.depthLimited, totalDirect: shallow.totalDirect, totalTransitive: shallow.totalTransitive }).toEqual({
        depthLimited: true,
        totalDirect: 2,
        totalTransitive: 0,
      });
      expect(shallow.riskReasons.some((r) => r.includes('lower bound'))).toBe(true);
      // A cap that is not a positive number takes the default, never an odd slice.
      for (const limit of [Number.NaN, 0, -1]) {
        const a = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root, limit });
        expect({ shown: a.directDependents.length, truncations: a.truncations }).toEqual({ shown: 2, truncations: {} });
      }
      // The payload: a missing or non-numeric limit is the default cap.
      const api = GraphQueryApi.fromStore(root);
      for (const limit of [undefined, '5', Number.NaN]) {
        const { payload } = buildGraphImpactPayload(api, api.neighbours(P1)!.node, { maxDepth: 5, limit: limit as never });
        expect(payload.limit).toBe(200);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('impact --full analyses the pinned generation: the code graph is not loaded a second time', () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      // A rules bridge store present (the case that reloaded the code graph).
      new BridgeStore(root).writeSnapshot([], [], {
        projectRoot: root,
        lastBuiltAt: new Date(0).toISOString(),
        lastBuildDurationMs: 0,
        sourceCounts: {},
      } as never);
      const api = GraphQueryApi.fromStore(root);
      const loads = spyOn(GraphStore.prototype, 'loadSnapshot');
      try {
        const r = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root, api });
        expect(r.totalDirect).toBe(2);
        expect(loads).toHaveBeenCalledTimes(0);
      } finally {
        loads.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a git revision git would read as an option is refused before git runs', () => {
    for (const bad of ['--output=/tmp/x', '-p', '', 'a b', 'HEAD\n--x', 'x'.repeat(513)]) expect(isSafeGitRevision(bad)).toBe(false);
    for (const ok of ['HEAD~1', 'origin/main', 'a33', '6f3cec1', 'v1.2.3^{commit}']) expect(isSafeGitRevision(ok)).toBe(true);
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const r = analyzeGraphImpact({ kind: 'gitref', ref: '--output=evil' }, { projectRoot: root });
      expect(r.normalizedTargets).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
