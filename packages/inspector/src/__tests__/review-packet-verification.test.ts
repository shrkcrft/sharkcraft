import { describe, expect, test } from 'bun:test';
import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import { makeRepoFixture } from './ci-toolchain-fixture.ts';
import { buildReviewPacket } from '../review-packet.ts';
import type { ISharkcraftInspection } from '../sharkcraft-inspector.ts';

function stub(config: unknown): ISharkcraftInspection {
  return {
    projectRoot: '/repo',
    knowledgeEntries: [],
    templates: [],
    pipelines: [],
    presetRegistry: { list: () => [] },
    workspace: { profiles: [] },
    ruleService: { list: () => [] },
    pathService: { list: () => [] },
    boundaryRegistry: { size: () => 0, list: () => [] },
    pipelineRegistry: { get: () => undefined },
    config,
  } as unknown as ISharkcraftInspection;
}

describe('review packet verification commands', () => {
  test('configured verificationCommands override the generic tsc/test default', () => {
    const packet = buildReviewPacket(
      stub({ verificationCommands: [{ id: 'v', command: 'make verify' }] }),
      { files: ['src/foo.ts'] },
    );
    expect(packet.verificationCommands.some((c) => c.startsWith('make verify') && c.includes('not checked'))).toBe(true);
    expect(packet.verificationCommands).not.toContain('<gate:typecheck>');
    // SharkCraft's own engine meta-checks stay as a generic prefix.
    expect(packet.verificationCommands).toContain('shrk doctor');
    expect(packet.verificationCommands).toContain('shrk check boundaries');
  });

  test('falls back to the repository\'s own typecheck/test scripts when nothing is configured', () => {
    const root = makeRepoFixture('npm', { scripts: { test: 'true', typecheck: 'true' } });
    const inspection = stub(null);
    (inspection as { workspace: unknown }).workspace = inspectWorkspaceSync({ startDir: root });
    const packet = buildReviewPacket(inspection, { files: ['src/foo.ts'] });
    expect(packet.verificationCommands).toContain(`cd ${root} && npm run typecheck`);
    expect(packet.verificationCommands).toContain(`cd ${root} && npm run test`);
    expect(packet.verificationCommands.join(' ')).not.toContain('bun');
  });

  test('a repository with no such scripts gets "nothing to run", never a guessed command', () => {
    const root = makeRepoFixture('npm', { scripts: {} });
    const inspection = stub(null);
    (inspection as { workspace: unknown }).workspace = inspectWorkspaceSync({ startDir: root });
    const packet = buildReviewPacket(inspection, { files: ['src/foo.ts'] });
    expect(packet.verificationCommands).toEqual(['shrk doctor', 'shrk check boundaries']);
    expect(packet.verificationNothingToRun?.join('\n')).toContain('nothing to run');
  });
});
