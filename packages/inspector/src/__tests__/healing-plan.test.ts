import { describe, expect, it } from 'bun:test';
import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import { makeRepoFixture } from './ci-toolchain-fixture.ts';
import {
  HEALING_PLAN_SCHEMA,
  buildHealingPlanFromCommand,
  buildHealingPlanFromError,
} from '../index.ts';

describe('healing plan', () => {
  it('classifies unknown command diagnostic', () => {
    const p = buildHealingPlanFromError('Unknown command: foo');
    expect(p.schema).toBe(HEALING_PLAN_SCHEMA);
    expect(p.detectedDiagnostics.find((d) => d.code === 'unknown-command')).toBeDefined();
    expect(p.recommendedCommands.length).toBeGreaterThan(0);
  });

  it('classifies missing module diagnostic', () => {
    const p = buildHealingPlanFromError('Cannot find module @shrkcrft/foo');
    expect(p.detectedDiagnostics.find((d) => d.code === 'missing-node-modules')).toBeDefined();
    // No workspace: the install command is not guessed.
    // The reason sits in the notes; a command list never holds prose.
    expect(p.recommendedCommands.join(' ')).not.toContain('bun install');
    expect(p.recommendedCommands.join(' ')).not.toContain('nothing to run');
    expect(p.notes.join('\n')).toContain('nothing to run');
  });

  it('missing module diagnostic names the repository\'s own install command', () => {
    const root = makeRepoFixture('pnpm');
    const ws = inspectWorkspaceSync({ startDir: root });
    const p = buildHealingPlanFromError('Cannot find module @shrkcrft/foo', ws);
    expect(p.recommendedCommands.join(' ')).toContain(`cd ${root} && pnpm install`);
    expect(p.recommendedCommands.join(' ')).not.toContain('bun');
  });

  it('classifies plan conflict via keywords', () => {
    const p = buildHealingPlanFromError('Plan conflict: anchor not found in barrel file');
    expect(p.likelyCauses.join(' ').toLowerCase()).toContain('conflict');
    expect(p.recommendedCommands.join(' ')).toContain('shrk plan simulate');
  });

  it('signing missing secret marks human approval', () => {
    const p = buildHealingPlanFromError(
      'pack signing failed: signature mismatch — SHARKCRAFT_PACK_SIGNING_KEY missing',
    );
    expect(p.humanApprovalRequired).toBe(true);
    expect(p.recommendedCommands.join(' ')).toContain('shrk packs sign');
  });

  it('generic fallback emits a triage command', () => {
    const p = buildHealingPlanFromError('something unhelpful here');
    expect(p.recommendedCommands.length).toBeGreaterThan(0);
    expect(p.forbiddenQuickFixes.length).toBeGreaterThan(0);
  });

  it('from-command marks the failed verification diagnostic', () => {
    const p = buildHealingPlanFromCommand('bun test', 1, 'tests failed');
    expect(p.detectedDiagnostics.find((d) => d.code === 'failed-verification')).toBeDefined();
  });
});
