/**
 * Preflight grounding: gate commands are overridable (so the CLI can ground
 * them in config.verificationCommands), and source-change classification is
 * monorepo-aware (nx / apps+libs), not only SharkCraft's own packages layout.
 */
import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import { makeRepoFixture } from './ci-toolchain-fixture.ts';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planChangedPreflight, PreflightProfile, PreflightAction } from '../changed-preflight.ts';

function gate(plan: ReturnType<typeof planChangedPreflight>, id: string) {
  return plan.gates.find((g) => g.id === id);
}

describe('planChangedPreflight grounding', () => {
  test('test/typecheck gate commands are overridable; defaults preserved otherwise', () => {
    const overridden = planChangedPreflight({
      projectRoot: '/tmp/does-not-exist',
      changedFiles: ['packages/x/src/a.ts'],
      profile: PreflightProfile.Strict,
      testCommand: 'pnpm -w test',
      typecheckCommand: 'pnpm -w typecheck',
    });
    expect(gate(overridden, 'tests')?.command).toBe('pnpm -w test');
    expect(gate(overridden, 'typecheck')?.command).toBe('pnpm -w typecheck');

    // Without an override the gates are the workspace's own scripts…
    const fixtureRoot = makeRepoFixture('npm', { scripts: { test: 'true', typecheck: 'true' } });
    const defaulted = planChangedPreflight({
      projectRoot: '/tmp/does-not-exist',
      changedFiles: ['packages/x/src/a.ts'],
      profile: PreflightProfile.Strict,
      workspace: inspectWorkspaceSync({ startDir: fixtureRoot }),
    });
    expect(gate(defaulted, 'tests')?.command).toBe(`cd ${fixtureRoot} && npm run test`);
    expect(gate(defaulted, 'typecheck')?.command).toBe(`cd ${fixtureRoot} && npm run typecheck`);
    // …and with neither, a gate the profile wants becomes NotRunnable and the verdict NOT VERIFIED (no invented command, no pass).
    const none = planChangedPreflight({
      projectRoot: '/tmp/does-not-exist',
      changedFiles: ['packages/x/src/a.ts'],
      profile: PreflightProfile.Strict,
    });
    expect(gate(none, 'tests')?.action).toBe(PreflightAction.NotRunnable);
    expect(none.verdict.action).toBe('not-verified');
    expect(gate(none, 'tests')?.reason).toContain('nothing to run');
  });

  test('apps/*/src counts as engine source on a monorepo (nx.json present)', () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-preflight-nx-'));
    try {
      writeFileSync(join(root, 'nx.json'), '{}');
      const plan = planChangedPreflight({
        projectRoot: root,
        changedFiles: ['apps/api/src/foo.ts'],
        profile: PreflightProfile.Standard,
        workspace: inspectWorkspaceSync({ startDir: makeRepoFixture('npm', { scripts: { typecheck: 'true' } }) }),
      });
      expect(gate(plan, 'typecheck')?.action).toBe(PreflightAction.Run);
      expect(gate(plan, 'boundaries')?.action).toBe(PreflightAction.Run);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('apps/*/src does NOT count as engine source without a monorepo signal', () => {
    const root = mkdtempSync(join(tmpdir(), 'shrk-preflight-plain-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'plain' }));
      const plan = planChangedPreflight({
        projectRoot: root,
        changedFiles: ['apps/api/src/foo.ts'],
        profile: PreflightProfile.Standard,
      });
      expect(gate(plan, 'typecheck')?.action).toBe(PreflightAction.Skip);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('caller-supplied sourceGlobs extend engine-source detection', () => {
    const plan = planChangedPreflight({
      projectRoot: '/tmp/does-not-exist',
      changedFiles: ['weird-root/thing.ts'],
      profile: PreflightProfile.Standard,
      sourceGlobs: ['weird-root/'],
      workspace: inspectWorkspaceSync({ startDir: makeRepoFixture('npm', { scripts: { typecheck: 'true' } }) }),
    });
    expect(gate(plan, 'typecheck')?.action).toBe(PreflightAction.Run);
  });
});
