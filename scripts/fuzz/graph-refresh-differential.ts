// Differential fuzzer: randomized incremental refresh (GraphRefreshMode.Changed) against a full
// graph build of the same tree. Not shipped; run by hand: bun run fuzz:graph (see README.md).
// Usage: bun run scripts/fuzz/graph-refresh-differential.ts [--from N] [--count M]
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
const G = new URL('../../packages/graph/src', import.meta.url).pathname;
const { buildFullIndex } = await import(G + '/indexer/index-builder.ts');
const { buildGraphInMemory } = await import(G + '/indexer/graph-build.ts');
const { refreshGraphIndex, GraphRefreshMode } = await import(G + '/indexer/graph-refresh.ts');
const { GraphStore } = await import(G + '/store/graph-store.ts');

function arg(name: string, dflt: number): number {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? Number(process.argv[i + 1]) : dflt;
  if (!Number.isFinite(v)) { console.error('bad ' + name); process.exit(2); }
  return v;
}
const FROM = arg('--from', 1);
const COUNT = arg('--count', 40);

let seed = FROM;
function rnd(): number { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;

const DIRS = ['src', 'src/util', 'src/feat', 'libs/a/src', 'libs/b/src'];
const NAMES = ['x', 'y', 'z', 'index', 'barrel', 'w'];
const EXT = ['.ts', '.tsx', '.d.ts'];
function randPath(): string {
  const d = pick(DIRS), n = pick(NAMES);
  const e = n === 'index' || rnd() < 0.7 ? '.ts' : pick(EXT);
  return `${d}/${n}${e}`;
}
function specTo(from: string, to: string): string {
  const fd = dirname(from).split('/'), td = dirname(to).split('/');
  let i = 0; while (i < fd.length && i < td.length && fd[i] === td[i]) i++;
  const up = fd.length - i; const rest = td.slice(i);
  let base = to.replace(/\.d\.ts$/, '').replace(/\.(tsx|ts)$/, '');
  const bn = base.split('/').pop()!;
  const parts = [...Array(up).fill('..'), ...rest, bn];
  let s = parts.join('/'); if (!s.startsWith('.')) s = './' + s;
  const r = rnd();
  if (bn === 'index' && r < 0.5) s = s.replace(/\/index$/, '') || '.'; // directory import
  else if (r < 0.7) s += '.js';
  if (s === '') s = '.';
  return s;
}
function content(path: string, all: string[]): string {
  const lines: string[] = [];
  const n = 1 + Math.floor(rnd() * 4);
  const exportedNames: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = pick(all);
    if (t === path) continue;
    const spec = rnd() < 0.08 ? '@lib/' + pick(['a', 'b']) : rnd() < 0.08 ? './data.json' : specTo(path, t);
    const r = rnd();
    const nm = pick(['p', 'q', 'r', 'k']);
    if (r < 0.2) lines.push(`import { ${nm} } from '${spec}';`);
    else if (r < 0.3) lines.push(`import type { ${nm} } from '${spec}';`);
    else if (r < 0.4) lines.push(`export * from '${spec}';`);
    else if (r < 0.5) lines.push(`export { ${nm} } from '${spec}';`);
    else if (r < 0.6) lines.push(`export { ${nm} as ${pick(['p','q'])} } from '${spec}';`);
    else if (r < 0.7) lines.push(`import d from '${spec}';\nexport const useD = d;`);
    else if (r < 0.8) lines.push(`const lazy = () => import('${spec}');`);
    else if (r < 0.85) lines.push(`import '${spec}';`);
    else if (r < 0.88) lines.push(`export { default as ${nm.toUpperCase()} } from '${spec}';`);
    else if (r < 0.91) lines.push(`export * as ns${i} from '${spec}';`);
    else if (r < 0.94) lines.push(`export { default } from '${spec}';`);
    else if (r < 0.96) lines.push(`import * as star${i} from '${spec}';\nexport const s${i} = star${i}.p;`);
    else if (r < 0.98) lines.push(`import d${i}, { ${nm} as ${nm}${i} } from '${spec}';\nexport const dd${i} = d${i}(${nm}${i});`);
    else lines.push(`import { ${nm} } from '${spec}';\nimport type { ${nm}2 } from '${spec}';\nexport const use_${i} = ${nm};`);
  }
  for (const nm of ['p', 'q', 'r', 'k']) if (rnd() < 0.3) { lines.push(`export const ${nm} = ${Math.floor(rnd()*9)};`); exportedNames.push(nm); }
  if (rnd() < 0.15) lines.push(`export default function dflt${Math.floor(rnd()*3)}() { return p; }`);
  if (rnd() < 0.2) { lines.push(`const loc${Math.floor(rnd()*3)} = 1;`); lines.push(`export { loc0, loc1 };`); }
  if (rnd() < 0.3) lines.push(`export function f${Math.floor(rnd()*3)}() { return ${pick(['p','q','r'])}; }`);
  return lines.join('\n') + '\n';
}
function write(root: string, rel: string, body: string) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); }

function diff(root: string): string[] {
  const published = new GraphStore(root).loadSnapshot();
  const full = buildGraphInMemory(root);
  const out: string[] = [];
  const cmp = (kind: string, a: ReadonlyMap<string, any>, b: ReadonlyMap<string, any>) => {
    for (const [id, row] of a) {
      if (!b.has(id)) out.push(`${kind} only incremental: ${JSON.stringify(row)}`);
      else if (JSON.stringify(row) !== JSON.stringify(b.get(id))) out.push(`${kind} differs: ${JSON.stringify(row)} != ${JSON.stringify(b.get(id))}`);
    }
    for (const [id, row] of b) if (!a.has(id)) out.push(`${kind} only full: ${JSON.stringify(row)}`);
  };
  cmp('node', published.nodes, full.nodes); cmp('edge', published.edges, full.edges); cmp('file', published.files, full.files);
  return out;
}

let bad = 0; const stats: Record<string, number> = {}; const est: Record<string, number> = {};
for (let t = 0; t < COUNT; t++) {
  const trialSeed = FROM + t;
  seed = trialSeed;
  const root = mkdtempSync(join(tmpdir(), 'fz-'));
  write(root, 'package.json', JSON.stringify({ name: 'root', private: true }));
  write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/a': ['libs/a/src/index.ts'], '@lib/b': ['libs/b/src/index.ts'] } } }));
  write(root, 'src/data.json', '{}');
  const live = new Set<string>();
  const universe = new Set<string>();
  for (let i = 0; i < 30; i++) universe.add(randPath());
  const all = [...universe];
  for (const p of all) if (rnd() < 0.7) live.add(p);
  for (const p of live) write(root, p, content(p, all));
  buildFullIndex({ projectRoot: root });
  const log: string[] = [];
  for (let round = 0; round < 3; round++) {
    const k = 1 + Math.floor(rnd() * 4);
    for (let m = 0; m < k; m++) {
      const op = rnd();
      const p = pick(all);
      if (op < 0.35) { if (!live.has(p)) { write(root, p, content(p, all)); live.add(p); log.push('add ' + p); } }
      else if (op < 0.6) { if (live.has(p)) { unlinkSync(join(root, p)); live.delete(p); log.push('del ' + p); } }
      else if (op < 0.85) { if (live.has(p)) { write(root, p, content(p, all)); log.push('mod ' + p); } }
      else { const q = pick(all); if (live.has(p) && !live.has(q)) { mkdirSync(dirname(join(root,q)),{recursive:true}); renameSync(join(root, p), join(root, q)); live.delete(p); live.add(q); log.push(`mv ${p}->${q}`); } }
    }
    const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'fz' });
    const d = diff(root); stats[r.state] = (stats[r.state] ?? 0) + 1; { const sn = new GraphStore(root).loadSnapshot(); for (const e of sn.edges.values()) { const k = e.kind + ':' + e.to.split(':')[0]; est[k] = (est[k] ?? 0) + 1; } }
    if (d.length) { bad++; console.log(`DIVERGE seed=${trialSeed} (rerun: --from ${trialSeed} --count 1) round ${round} state=${r.state} DIVERGES (${d.length}):\n  ops: ${log.join(' | ')}\n  ${d.slice(0, 4).join('\n  ')}`); break; }
  }
  rmSync(root, { recursive: true, force: true });
}
console.log(`graph-refresh-differential: seeds ${FROM}..${FROM + COUNT - 1}, divergent ${bad}`, stats);
process.exit(bad > 0 ? 1 : 0);
