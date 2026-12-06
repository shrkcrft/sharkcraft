import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { buildFullIndex } from '@shrkcrft/graph';
import { analyzeGraphImpact } from '@shrkcrft/impact-engine';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../../../mcp-server/src/tools/index.ts';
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

const ids = (l: Array<{ id: string }>): string[] => l.map((n) => n.id).sort();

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

describe('alpha.33 WP2: pinned closure answers (V2.2)', () => {
  test('file, symbol and package anchors through the CLI and MCP', async () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      expect(await answers(root, P1.slice(5))).toEqual({ cli: FILE_CLOSURE, mcp: FILE_CLOSURE });
      expect(await answers(root, 'symbol:packages/p1/src/index.ts#core')).toEqual({ cli: SYMBOL_CLOSURE, mcp: SYMBOL_CLOSURE });
      expect(await answers(root, 'package:@demo/p1')).toEqual({
        cli: { direct: ['package:@demo/p2'], transitive: ['package:@demo/p3'], totalReached: 2 },
        // PINNED DEFECT (D9): the MCP copy follows importers past depth 1, so a
        // package anchor stops at its direct dependents.
        mcp: { direct: ['package:@demo/p2'], transitive: [], totalReached: 1 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the impact engine for a file and a symbol', () => {
    const root = a33ImpactFixture();
    try {
      buildFullIndex({ projectRoot: root });
      const ref = (l: Array<{ id: string }>): string[] => l.map((r) => r.id).sort();
      const f = analyzeGraphImpact({ kind: 'files', files: [P1.slice(5)] }, { projectRoot: root });
      expect({ direct: ref(f.directDependents), transitive: ref(f.transitiveDependents), likelyTests: ref(f.likelyTests) }).toEqual({
        direct: FILE_CLOSURE.direct,
        transitive: FILE_CLOSURE.transitive,
        likelyTests: ['file:packages/p3/src/deep.spec.ts'],
      });
      const s = analyzeGraphImpact({ kind: 'symbol', symbolId: 'symbol:packages/p1/src/index.ts#core' }, { projectRoot: root });
      // PINNED DEFECT: the engine walks importers from the symbol node itself,
      // which has none, so a symbol input reaches no dependents.
      expect({ direct: ref(s.directDependents), transitive: ref(s.transitiveDependents), likelyTests: ref(s.likelyTests) }).toEqual({
        direct: [],
        transitive: [],
        likelyTests: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
