import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preflightCommand } from '../commands/preflight.command.ts';

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function repo(scripts: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-preflight-nv-'));
  roots.push(root);
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', scripts }));
  mkdirSync(join(root, 'packages', 'x', 'src'), { recursive: true });
  return root;
}

async function run(root: string, flags: Record<string, string | boolean>): Promise<{ code: number; out: string }> {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: string | Uint8Array): boolean => {
    out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = (await preflightCommand.run({
      positional: [],
      flags: new Map<string, string | boolean>([['cwd', root], ...Object.entries(flags)]),
      multiFlags: new Map(),
    })) as number;
    return { code, out };
  } finally {
    process.stdout.write = orig;
  }
}

describe('preflight: a gate with no command is never a pass (B1)', () => {
  const base = { files: 'packages/x/src/a.ts', profile: 'strict', explain: true };

  test('strict, engine file changed, no test/typecheck script: NOT VERIFIED, exit 2, gates listed with their reason', async () => {
    const r = await run(repo({}), base);
    expect(r.code).toBe(2);
    expect(r.out).toContain('NOT RUNNABLE 2');
    expect(r.out).toContain('NOT VERIFIED');
    expect(r.out).toContain('test: nothing to run — package.json has no "test" script');
    expect(r.out).toContain('typecheck: nothing to run');
    expect(r.out).not.toContain('No gates need to run');
  });

  test('--json carries the verdict and exits 2', async () => {
    const r = await run(repo({}), { ...base, json: true });
    expect(r.code).toBe(2);
    const plan = (JSON.parse(r.out) as { plan: { verdict: { action: string }; gates: { id: string; action: string }[] } }).plan;
    expect(plan.verdict.action).toBe('not-verified');
    expect(plan.gates.filter((g) => g.action === 'not-runnable').map((g) => g.id).sort()).toEqual(['tests', 'typecheck']);
  });

  test('with both scripts present there is nothing unverified', async () => {
    const r = await run(repo({ test: 'true', typecheck: 'true' }), base);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('NOT RUNNABLE');
  });

  test('a gate that is a Skip for a reason of its own (no engine change) stays a Skip, not a verdict', async () => {
    const r = await run(repo({}), { files: 'docs/readme.md', profile: 'standard', explain: true });
    expect(r.code).toBe(0);
  });
});
