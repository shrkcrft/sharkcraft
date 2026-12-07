import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSharkcraft } from '@shrkcrft/inspector';
import { ALL_TOOLS } from '../tools/index.ts';

let base = '';
let root = '';
let outsideFile = '';
let ctx: { cwd: string; inspection: unknown };
beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'shrk-path-ids-'));
  root = join(base, 'proj');
  const sc = join(root, '.sharkcraft');
  mkdirSync(join(sc, 'sessions', 'ok'), { recursive: true });
  writeFileSync(join(sc, 'sessions', 'ok', 'task.md'), '# fine task\n');
  // a sibling of each store, reachable only through a traversal id
  mkdirSync(join(sc, 'outside'), { recursive: true });
  for (const f of ['task.md', 'spec.md', 'verification.json']) writeFileSync(join(sc, 'outside', f), 'SECRET-MARKER');
  mkdirSync(join(sc, 'specs', 'ok'), { recursive: true });
  writeFileSync(join(sc, 'specs', 'ok', 'verification.json'), '{"verdict":"pass"}');
  mkdirSync(join(sc, 'feed'), { recursive: true });
  writeFileSync(join(sc, 'feed', 'good.jsonl'), '{"emittedAt":"2026-01-01T00:00:00Z","n":1}\n');
  writeFileSync(join(sc, 'secret.jsonl'), '{"n":"SECRET-MARKER"}\n');
  mkdirSync(join(sc, 'smart-context'), { recursive: true });
  writeFileSync(join(sc, 'smart-context', 'p.plan.json'), '{"likelyFilesToModify":[]}');
  writeFileSync(join(sc, 'secret.plan.json'), '{"x":"SECRET-MARKER"}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  outsideFile = join(base, 'elsewhere.ts');
  writeFileSync(outsideFile, 'export {};\n');
  symlinkSync(base, join(root, 'linkout'));
  ctx = { cwd: root, inspection: await inspectSharkcraft({ cwd: root }) };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!;
type Res = { isError?: boolean; data?: unknown; text?: string; error?: { code: string } };
const run = async (name: string, input: Record<string, unknown>): Promise<Res> => (await tool(name).handler(input, ctx as never)) as Res;
const BAD = () => ['../outside', '..', 'a/b', join(base, 'proj', '.sharkcraft', 'outside')];

describe('get_session', () => {
  test('refuses a traversal id and an absolute id, and reads nothing outside the store', async () => {
    for (const id of BAD()) {
      const res = await run('get_session', { id });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).not.toContain('SECRET-MARKER');
    }
  });
  test('a valid id works and the result carries the id, not an absolute directory', async () => {
    const res = await run('get_session', { id: 'ok' });
    expect(res.isError).toBeFalsy();
    const data = res.data as Record<string, unknown>;
    expect(data['id']).toBe('ok');
    expect(data['task']).toBe('# fine task');
    expect(JSON.stringify(data)).not.toContain(base);
  });
});

describe('spec tools', () => {
  for (const name of ['get_spec', 'get_spec_review', 'get_spec_verification']) {
    test(`${name}: a traversal id is refused and reads nothing`, async () => {
      for (const id of BAD()) {
        const res = await run(name, { id });
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res)).not.toContain('SECRET-MARKER');
      }
    });
  }
  test('get_spec_verification still reads a valid id', async () => {
    const res = await run('get_spec_verification', { id: 'ok' });
    expect(res.data).toEqual({ verdict: 'pass' });
  });
});

describe('smart_context_feed', () => {
  test('a slug with a path separator is refused', async () => {
    for (const slug of ['../secret', 'a/b', join(base, 'proj', '.sharkcraft', 'secret')]) {
      const res = await run('smart_context_feed', { mode: 'tail', slug });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).not.toContain('SECRET-MARKER');
    }
  });
  test('a valid slug still tails the feed', async () => {
    const res = await run('smart_context_feed', { mode: 'tail', slug: 'good' });
    expect(res.isError).toBeFalsy();
    expect((res.data as { packets: unknown[] }).packets.length).toBe(1);
  });
});

describe('plan_quality_review', () => {
  test('a planFrom slug with a path separator is refused', async () => {
    for (const slug of ['../secret', 'a/b']) {
      const res = await run('plan_quality_review', { planFrom: { slug } });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).not.toContain('SECRET-MARKER');
    }
  });
  test('a valid planFrom slug still reads the plan', async () => {
    const res = await run('plan_quality_review', { planFrom: { slug: 'p' } });
    expect(res.isError).toBeFalsy();
    expect((res.data as { parsed: boolean }).parsed).toBe(true);
  });
  test('a referenced path outside the project root gives the same answer whether or not it exists', async () => {
    const plan = (path: string) => JSON.stringify({ likelyFilesToModify: [{ path }] });
    const existing = await run('plan_quality_review', { plan: plan(outsideFile) });
    const missing = await run('plan_quality_review', { plan: plan(join(base, 'does-not-exist.ts')) });
    const viaLink = await run('plan_quality_review', { plan: plan('linkout/elsewhere.ts') });
    const strip = (r: Res) => JSON.stringify((r.data as { findings: { message: string }[] }).findings.map((f) => f.message.replace(/Path ".*?"/, 'Path')));
    expect(strip(existing)).toBe(strip(missing));
    expect(strip(viaLink)).toBe(strip(missing));
    expect(strip(existing)).toContain('outside the project root');
  });
  test('a path inside the root is still checked for existence', async () => {
    const res = await run('plan_quality_review', { plan: JSON.stringify({ likelyFilesToModify: [{ path: 'package.json' }, { path: 'src/nope.ts' }] }) });
    const msgs = (res.data as { findings: { message: string }[] }).findings.map((f) => f.message);
    expect(msgs.some((m) => m.includes('src/nope.ts') && m.includes('does not exist'))).toBe(true);
    expect(msgs.some((m) => m.includes('package.json'))).toBe(false);
  });
});

describe('bundle tools', () => {
  test('replay_bundle_apply and get_bundle_diff refuse a traversal id', async () => {
    expect((await run('get_bundle_diff', { a: '../outside', b: '..' })).isError).toBe(true);
    const replay = await run('replay_bundle_apply', { bundleId: '../outside' });
    expect(JSON.stringify(replay)).not.toContain('SECRET-MARKER');
    expect((replay.data as { status?: string }).status).toBe('missing');
  });
});
