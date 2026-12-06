/**
 * Child process for the alpha.33 store tests (publication, pruning, crashes,
 * the writer lock). Run with bun: `bun a33-store-child.ts <mode> <root> ...`.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { GraphStore } from '../../store/graph-store.ts';
import { _setGenerationFaultHookForTests, PublishOutcome } from '../../store/generation-store.ts';
import { acquireWriterLock, LockAcquireOutcome, sleepSync } from '../../store/writer-lock.ts';
import { NodeKind } from '../../schema/node-kind.ts';
import type { INode } from '../../schema/node.ts';

const [mode, root, ...rest] = process.argv.slice(2);
const store = new GraphStore(root!);

/** A snapshot whose content encodes `n` (n file nodes), so a mixed read is detectable. */
function snapshotOf(n: number): { nodes: INode[]; files: Parameters<GraphStore['writeSnapshot']>[2] } {
  const nodes: INode[] = [];
  const files = [];
  for (let i = 0; i < n; i += 1) {
    nodes.push({ id: `file:f${i}.ts`, kind: NodeKind.File, label: `f${i}.ts`, path: `f${i}.ts`, data: { n } });
    files.push({ path: `f${i}.ts`, mtime: 1, mtimeNs: '1', ctimeNs: '1', ino: String(i + 1), sha1: String(n), sizeBytes: n, language: 'typescript', nodeId: `file:f${i}.ts` });
  }
  return { nodes, files };
}

function partial(n: number) {
  return { projectRoot: root!, lastIndexedAt: 'x', lastIndexDurationMs: 0, filesIndexed: n, nodesByKind: {}, edgesByKind: {}, workspacePackages: [] };
}

if (mode === 'publish') {
  // publish <root> <count> <out> <sizeBase>: build on the current pointer, publish
  // with the exclusive link, record each outcome. No lock: correctness must hold.
  const [count, out, sizeBase] = rest;
  for (let i = 0; i < Number(count); i += 1) {
    const writer = store.generations.beginGeneration('test-publish');
    const base = store.generations.current();
    if (!store.generations.confirmBase(base)) {
      store.generations.abandon(writer);
      appendFileSync(out!, JSON.stringify({ pid: process.pid, outcome: 'moved' }) + '\n');
      continue;
    }
    const n = Number(sizeBase) + (i % 5);
    const s = snapshotOf(n);
    store.writeGeneration(writer, s.nodes, [], s.files, partial(n));
    const pub = store.generations.publish(writer, base?.seq ?? 0);
    if (pub.outcome === PublishOutcome.Published) {
      appendFileSync(out!, JSON.stringify({ pid: process.pid, outcome: 'published', seq: pub.ref!.seq, id: pub.ref!.id }) + '\n');
      store.generations.prune();
    } else {
      store.generations.abandon(writer);
      appendFileSync(out!, JSON.stringify({ pid: process.pid, outcome: 'superseded', base: base?.seq ?? 0 }) + '\n');
    }
  }
} else if (mode === 'read') {
  // read <root> <durationMs> <out>: load in a loop; every successful load must be one generation.
  const [duration, out] = rest;
  const until = Date.now() + Number(duration);
  let ok = 0;
  let failed = 0;
  let mixed = 0;
  while (Date.now() < until) {
    try {
      const snap = store.loadSnapshot();
      const n = snap.nodes.size;
      const consistent =
        snap.manifest.generation === snap.generation?.id &&
        snap.manifest.filesIndexed === n &&
        snap.files.size === n &&
        [...snap.nodes.values()].every((node) => node.data?.['n'] === n) &&
        [...snap.files.values()].every((f) => f.sha1 === String(n));
      if (consistent) ok += 1;
      else mixed += 1;
    } catch {
      failed += 1;
    }
  }
  writeFileSync(out!, JSON.stringify({ ok, failed, mixed }));
} else if (mode === 'crash') {
  // crash <root> <step>: publish one snapshot and die (SIGKILL) at <step>.
  const [stepName, size] = rest;
  _setGenerationFaultHookForTests((s) => {
    if (s === stepName) process.kill(process.pid, 'SIGKILL');
  });
  const n = Number(size ?? 7);
  const s = snapshotOf(n);
  if (stepName === 'half-written') {
    const writer = store.generations.beginGeneration('test-crash');
    writeFileSync(`${writer.dir}/files.json`, '{"partial":');
    process.kill(process.pid, 'SIGKILL');
  }
  store.writeSnapshot(s.nodes, [], s.files, partial(n));
} else if (mode === 'lock') {
  // lock <root> <holdMs> <out> <waitMs>: take the writer lock, record the held interval.
  const [hold, out, wait] = rest;
  const r = acquireWriterLock(store.storeDir, 'test-lock', Date.now() + Number(wait ?? 20000));
  if (r.outcome !== LockAcquireOutcome.Acquired) {
    appendFileSync(out!, JSON.stringify({ pid: process.pid, outcome: 'timed-out' }) + '\n');
  } else {
    const start = Date.now();
    sleepSync(Number(hold));
    const end = Date.now();
    r.lock!.release();
    appendFileSync(out!, JSON.stringify({ pid: process.pid, outcome: 'held', start, end }) + '\n');
  }
} else if (mode === 'register-and-wait') {
  // register-and-wait <root> <out> <waitMs>: register a writer, confirm a base, then
  // stall (a delayed writer) before trying to publish on that base.
  const [out, wait] = rest;
  const writer = store.generations.beginGeneration('test-delayed');
  const base = store.generations.current();
  writeFileSync(`${out}.ready`, String(base?.seq ?? 0));
  sleepSync(Number(wait));
  const s = snapshotOf(3);
  store.writeGeneration(writer, s.nodes, [], s.files, partial(3));
  const pub = store.generations.publish(writer, base?.seq ?? 0);
  if (pub.outcome !== PublishOutcome.Published) store.generations.abandon(writer);
  writeFileSync(out!, JSON.stringify({ outcome: pub.outcome, base: base?.seq ?? 0, seq: pub.ref?.seq ?? null }));
}

if (mode === 'refresh') {
  // refresh <root> <read|changed|full> <out>: one writer entry point.
  const { refreshGraphIndex, GraphRefreshMode } = await import('../../indexer/graph-refresh.ts');
  const [which, out] = rest;
  const m = which === 'read' ? GraphRefreshMode.Read : which === 'full' ? GraphRefreshMode.Full : GraphRefreshMode.Changed;
  const r = refreshGraphIndex({ projectRoot: root!, mode: m, command: `test-${which}`, lockWaitMs: 60000 });
  appendFileSync(out!, JSON.stringify({ which, state: r.state, seq: r.generation?.seq ?? null }) + '\n');
}
