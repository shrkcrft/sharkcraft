// Differential fuzzer B: barrel / re-export chains, refresh (GraphRefreshMode.Changed) against a full
// build. Not shipped; run by hand: bun run fuzz:graph (see README.md).
// Usage: bun run scripts/fuzz/graph-refresh-differential-b.ts [--from N] [--count M]
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
const P = new URL('../../packages/graph/src', import.meta.url).pathname;
const { buildFullIndex } = await import(P + '/indexer/index-builder.ts');
const { buildGraphInMemory } = await import(P + '/indexer/graph-build.ts');
const { refreshGraphIndex, GraphRefreshMode } = await import(P + '/indexer/graph-refresh.ts');
const { GraphStore } = await import(P + '/store/graph-store.ts');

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
const NAMES = ['p', 'q', 'r', 'k'];
const LEAVES = ['src/m1.ts', 'src/m2.ts', 'src/m3.ts'];
const BARRELS = ['src/b1.ts', 'src/b2.ts', 'src/b3.ts', 'src/dir/index.ts'];
const CONSUMERS = ['src/c1.ts', 'src/c2.ts', 'src/c3.ts'];
const spec = (from: string, to: string) => { const rel = to.replace(/\.ts$/, '').replace(/^src\//, ''); const fromDir = dirname(from); const base = fromDir === 'src' ? './' + rel : '../' + rel; return base.replace(/\/index$/, rnd() < 0.5 ? '' : '/index'); };
function leaf(): string {
  const l: string[] = [];
  for (const n of NAMES) { const r = rnd(); if (r < 0.3) l.push(`export const ${n} = 1;`); else if (r < 0.4) l.push(`export function ${n}() { return 1; }`); else if (r < 0.45) l.push(`export class ${n} {}`); }
  if (rnd() < 0.3) l.push(`export default function ${pick(['dA','dB'])}() { return 1; }`);
  return l.join('\n') + '\n';
}
function barrel(self: string): string {
  const l: string[] = []; const all = [...LEAVES, ...BARRELS.filter((b) => b !== self)];
  const n = 1 + Math.floor(rnd() * 4); const used = new Set<string>(); let hasDefault = false; let stars = 0;
  for (let i = 0; i < n; i++) {
    const t = spec(self, pick(all)); const r = rnd(); const a = pick(NAMES), b = pick(NAMES);
    if (r < 0.3) l.push(`export * from '${t}';`);
    else if (r < 0.5) { if (used.has(a)) continue; used.add(a); l.push(`export { ${a} } from '${t}';`); }
    else if (r < 0.7) { if (used.has(b)) continue; used.add(b); l.push(`export { ${a} as ${b} } from '${t}';`); }
    else if (r < 0.8) { if (used.has(a)) continue; used.add(a); l.push(`export { default as ${a} } from '${t}';`); }
    else if (r < 0.85) { if (hasDefault) continue; hasDefault = true; l.push(`export { default } from '${t}';`); }
    else if (r < 0.9) l.push(`export * as ns${i} from '${t}';`);
    else if (r < 0.95) { if (used.has(a)) continue; used.add(a); l.push(`export const ${a} = 3;`); }
    else { if (hasDefault) continue; hasDefault = true; l.push(`export default class Dflt${Math.floor(rnd()*2)} {}`); }
  }
  return l.join('\n') + '\n';
}
function consumer(self: string): string {
  const l: string[] = []; const all = [...LEAVES, ...BARRELS]; const used = new Set<string>();
  const n = 1 + Math.floor(rnd() * 3); let k = 0;
  for (let i = 0; i < n; i++) {
    const t = spec(self, pick(all)); const r = rnd();
    const names = [...new Set([pick(NAMES), pick(NAMES), pick(NAMES)])].slice(0, 1 + Math.floor(rnd()*3)).filter((x) => !used.has(x));
    if (names.length === 0) continue;
    if (r < 0.6) { for (const x of names) used.add(x); l.push(`import { ${names.join(', ')} } from '${t}';`); for (const nm of names) { const u = rnd(); l.push(u < 0.4 ? `export const u${k++} = ${nm}();` : u < 0.7 ? `export const u${k++} = ${nm};` : u < 0.85 ? `export class U${k++} extends ${nm} {}` : `export const u${k++} = new ${nm}();`); } }
    else if (r < 0.7) { used.add(names[0]!); l.push(`import type { ${names[0]} } from '${t}';`); l.push(`export type T${k++} = ${names[0]};`); }
    else if (r < 0.85) { l.push(`import dd${i} from '${t}';`); l.push(`export const d${i} = dd${i}();`); }
    else { l.push(`import { ${names[0]} as al${i} } from '${t}';`); l.push(`export const a${i} = al${i};`); }
  }
  return l.join('\n') + '\n';
}
function gen(p: string): string { return LEAVES.includes(p) ? leaf() : BARRELS.includes(p) ? barrel(p) : consumer(p); }
function write(root: string, rel: string, body: string) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); }
function diff(root: string): string[] {
  const a = new GraphStore(root).loadSnapshot(), b = buildGraphInMemory(root); const out: string[] = [];
  for (const [k, m, n] of [['node', a.nodes, b.nodes], ['edge', a.edges, b.edges], ['file', a.files, b.files]] as any) {
    for (const [id, row] of m) { if (!n.has(id)) out.push(`${k} only inc: ${JSON.stringify(row)}`); else if (JSON.stringify(row) !== JSON.stringify(n.get(id))) out.push(`${k} differs: ${JSON.stringify(row)} != ${JSON.stringify(n.get(id))}`); }
    for (const [id, row] of n) if (!m.has(id)) out.push(`${k} only full: ${JSON.stringify(row)}`);
  } return out;
}
let bad = 0; const states: Record<string, number> = {};
for (let t = 0; t < COUNT; t++) {
  const trialSeed = FROM + t;
  seed = trialSeed;
  const root = mkdtempSync(join(tmpdir(), 'fb-'));
  write(root, 'package.json', '{"name":"d"}');
  const all = [...LEAVES, ...BARRELS, ...CONSUMERS]; const live = new Set<string>(); const contents: Record<string,string> = {};
  for (const p of all) if (rnd() < 0.9) { live.add(p); contents[p] = gen(p); write(root, p, contents[p]!); }
  buildFullIndex({ projectRoot: root }); const log: string[] = [`INITIAL:\n` + [...live].sort().map((p) => `--- ${p}\n${contents[p]}`).join('')];
  let failed = false;
  for (let round = 0; round < 4 && !failed; round++) {
    const k = 1 + Math.floor(rnd() * 3);
    for (let m = 0; m < k; m++) { const p = pick(all); const op = rnd();
      if (op < 0.15 && live.has(p)) { unlinkSync(join(root, p)); live.delete(p); log.push(`R${round} del ${p}`); }
      else { contents[p] = gen(p); write(root, p, contents[p]!); live.add(p); log.push(`R${round} write ${p}:\n${contents[p]}`); } }
    const r = refreshGraphIndex({ projectRoot: root, mode: GraphRefreshMode.Changed, command: 'fz' }); states[r.state] = (states[r.state] ?? 0) + 1;
    const d = diff(root).filter((x) => !(r.state === 'current' && x.startsWith('file ')));
    if (d.length) { bad++; failed = true; console.log(`DIVERGE seed=${trialSeed} (rerun: --from ${trialSeed} --count 1) round=${round}\n${log.join('\n')}\n -> ${d.slice(0, 3).join('\n -> ')}`); }
  }
  if (!failed || process.env.KEEP !== '1') rmSync(root, { recursive: true, force: true }); else console.log('KEPT', root);
}
console.log(`graph-refresh-differential-b: seeds ${FROM}..${FROM + COUNT - 1}, divergent ${bad}`, states);
process.exit(bad > 0 ? 1 : 0);
