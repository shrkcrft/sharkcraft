/**
 * V3.10 — each family of command printers, on an npm fixture: no `bun`
 * command, and every command grounded (its script exists in the fixture's
 * package.json). Where the fixture has no script for a gate, the printer says
 * "nothing to run" instead of inventing one.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectWorkspaceSync } from '@shrkcrft/workspace';
import {
  analyzeImpact,
  buildAgentContract,
  buildAgentOrchestrationPlan,
  buildCiToolchain,
  findSchemaInventoryEntry,
  SchemaStatus,
  CHANGED_PREFLIGHT_SCHEMA,
  expandConfiguredCommand,
  expandKnowledgeEntryCommands,
  expandPipelineCommands,
  buildStartHereReport,
  buildRepositoryMap,
  decomposeTask,
  renderOrchestrationText,
  buildHealingPlanFromError,
  buildReviewPacket,
  buildTaskPacket,
  inspectSharkcraft,
  planChangedPreflight,
  PreflightAction,
  analyzeTestImpact,
  wholeSuiteTestCommand,
  renderBundleReplayWorkflow,
  renderGitlabCiWorkflow,
  renderQualityCiWorkflow,
  resolveContractTemplate,
  AI_AGENT_SAFE_CHANGE_TEMPLATE,
  RELEASE_TASK_TEMPLATE,
  rankRecommendationCandidates,
  RECOMMEND_RECIPES,
} from '../index.ts';
import { makeRepoFixture } from './ci-toolchain-fixture.ts';

const SCRIPTS = { test: 'node --test', typecheck: 'tsc --noEmit' };

/** An npm repository with `test` and `typecheck` scripts and a source file with a test beside it. */
function npmRepo(scripts: Record<string, string> = SCRIPTS): string {
  const root = makeRepoFixture('npm', {
    scripts,
    files: {
      'src/a.ts': 'export const a = 1;\n',
      'src/a.test.ts': "import { a } from './a.ts';\n",
    },
  });
  mkdirSync(join(root, 'sharkcraft'), { recursive: true });
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.ts'), 'export default {};\n');
  return root;
}

const BUN = /\bbun\b(?!\.lock)/;
function noBun(text: string, what: string): void {
  const hit = text.split('\n').find((l) => BUN.test(l));
  expect(hit === undefined ? '' : `${what}: ${hit}`).toBe('');
}

describe('V3.10 task packet', () => {
  test('a declared gate resolves to the fixture\'s own script', async () => {
    const root = npmRepo();
    writeFileSync(
      join(root, 'sharkcraft', 'sharkcraft.config.ts'),
      "export default { verificationCommands: [{ id: 'tc', command: '<gate:typecheck>' }, { id: 't', command: '<pm-run> test' }] };\n",
    );
    const inspection = await inspectSharkcraft({ cwd: root });
    const packet = buildTaskPacket(inspection, 'add a feature to a');
    const text = packet.verificationCommands.join('\n');
    noBun(text, 'task packet');
    expect(text).toContain(`cd ${root} && npm run typecheck`);
    expect(text).toContain('npm run test');
  });
  test('a declared gate the repository has no script for: nothing to run, and why', async () => {
    const root = npmRepo({});
    writeFileSync(
      join(root, 'sharkcraft', 'sharkcraft.config.ts'),
      "export default { verificationCommands: [{ id: 'tc', command: '<gate:typecheck>' }] };\n",
    );
    const inspection = await inspectSharkcraft({ cwd: root });
    const packet = buildTaskPacket(inspection, 'add a feature to a');
    expect(packet.verificationCommands.filter((c) => /npm|bun/.test(c))).toEqual([]);
    expect(packet.verificationNothingToRun?.join('\n')).toContain('typecheck: nothing to run');
  });
});

describe('V3.10 review packet', () => {
  test('gates come from the fixture', async () => {
    const root = npmRepo();
    const inspection = await inspectSharkcraft({ cwd: root });
    const packet = buildReviewPacket(inspection, { files: ['src/a.ts'] });
    const text = packet.verificationCommands.join('\n');
    noBun(text, 'review packet');
    expect(text).toContain('npm run test');
  });
});

describe('V3.10 impact', () => {
  test('suggested commands are built, the minimal one names the real test file', async () => {
    const root = npmRepo();
    const inspection = await inspectSharkcraft({ cwd: root });
    const impact = await analyzeImpact(inspection, { files: ['src/a.ts'] } as never);
    const all = [...impact.suggestedTestCommands, ...impact.suggestedValidationCommands, ...impact.suggestedFullTestCommands].join('\n');
    noBun(all, 'impact');
    expect(all).toContain('npm run test -- ');
    // `tests impact` names the repository's whole-suite command, never a targeted one (WP5 adds those).
    const t = analyzeTestImpact(inspection, { files: ['src/a.ts'] });
    const whole = wholeSuiteTestCommand(inspection);
    noBun(whole.display ?? '', 'tests impact');
    expect(whole.display).toContain('npm run test');
    expect(whole.display).not.toContain(' -- ');
    expect(t.specs.map((s) => s.path)).toContain('src/a.test.ts');
  });
  test('a repository without a test script prints nothing to run', async () => {
    const root = npmRepo({});
    const inspection = await inspectSharkcraft({ cwd: root });
    const whole = wholeSuiteTestCommand(inspection);
    expect(whole.display).toBeUndefined();
    expect(whole.nothingToRun).toContain('nothing to run');
  });
});

describe('V3.10 delegate / agent contract / orchestration', () => {
  test('contract validations are the fixture\'s', async () => {
    const root = npmRepo();
    const inspection = await inspectSharkcraft({ cwd: root });
    const contract = await buildAgentContract('add a feature to a', inspection, {});
    noBun(contract.requiredValidations.join('\n'), 'agent contract');
    expect(contract.requiredValidations.join('\n')).toContain('npm run typecheck');
    const plan = await buildAgentOrchestrationPlan('add a feature to a', inspection, {} as never);
    noBun(plan.validationCommands.join('\n'), 'orchestration');
  });
});

describe('V3.10 recommend recipes', () => {
  test('the release recipe has no literal bun command', () => {
    for (const r of RECOMMEND_RECIPES) {
      for (const rec of r.recommendations) noBun(rec.command, `recipe ${r.id}`);
    }
  });
  test('ranked candidates for a release task carry the fixture\'s command or none', async () => {
    const root = npmRepo({ ...SCRIPTS, 'release:preflight': 'node preflight.js' });
    const inspection = await inspectSharkcraft({ cwd: root });
    const ranked = await rankRecommendationCandidates(inspection, 'publish a release');
    const cmds = ranked.candidates.map((c) => c.command).join('\n');
    noBun(cmds, 'recommend');
    expect(cmds).toContain('npm run release:preflight');
    const bare = await inspectSharkcraft({ cwd: npmRepo() });
    const none = await rankRecommendationCandidates(bare, 'publish a release');
    expect(none.candidates.map((c) => c.command).join('\n')).not.toContain('release:preflight');
  });
});

describe('V3.10 preflight and contract templates', () => {
  test('changed-only preflight gates are the fixture\'s scripts, or a Skip that says why', () => {
    const root = npmRepo();
    const ws = inspectWorkspaceSync({ startDir: root });
    const plan = planChangedPreflight({ projectRoot: root, changedFiles: ['packages/x/src/a.ts'], workspace: ws });
    const tests = plan.gates.find((g) => g.id === 'tests');
    expect(tests?.command).toBe(`cd ${root} && npm run test`);
    const bare = inspectWorkspaceSync({ startDir: npmRepo({}) });
    const plan2 = planChangedPreflight({ projectRoot: root, changedFiles: ['packages/x/src/a.ts'], workspace: bare });
    const t2 = plan2.gates.find((g) => g.id === 'tests');
    expect(t2?.command).toBe('');
    expect(t2?.action).toBe(PreflightAction.NotRunnable);
    expect(t2?.reason).toContain('nothing to run');
    expect(plan2.verdict.action).toBe('not-verified');
  });
  test('contract templates carry gate tokens, expanded per repository', () => {
    const ws = inspectWorkspaceSync({ startDir: npmRepo() });
    const t = resolveContractTemplate(AI_AGENT_SAFE_CHANGE_TEMPLATE, ws);
    noBun(JSON.stringify(t), 'contract template');
    expect(t.defaultRequiredValidations[0]).toContain('npm run test');
    const bare = resolveContractTemplate(AI_AGENT_SAFE_CHANGE_TEMPLATE, inspectWorkspaceSync({ startDir: npmRepo({}) }));
    expect(bare.defaultRequiredValidations).toEqual(['shrk doctor']);
    expect(bare.requiredValidationsNothingToRun?.join('\n')).toContain('nothing to run');
    const release = resolveContractTemplate(RELEASE_TASK_TEMPLATE, ws);
    noBun(JSON.stringify(release), 'release template');
  });
});

describe('V3.10 CI scaffold', () => {
  test('GitHub, GitLab and bundle-replay files on an npm fixture run npm, never bun', () => {
    const root = npmRepo();
    const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
    if (!r.ok) throw new Error(r.reason);
    const t = r.toolchain;
    const gh = renderQualityCiWorkflow({ toolchain: t, withQuality: true, withPolicy: true, withImpact: true, withNodeCompat: true });
    const gl = renderGitlabCiWorkflow({ toolchain: t, withQuality: true });
    const replay = renderBundleReplayWorkflow({ toolchain: t, schedule: 'weekly' });
    for (const [what, body] of [['github', gh], ['gitlab', gl], ['replay', replay]] as const) noBun(body, what);
    expect(gh).toContain('npm ci');
    expect(gh).toContain('actions/setup-node@v4');
    expect(gh).toContain('npm exec --no -- shrk doctor');
    expect(gh).not.toContain('compat:node');
    expect(gl).toContain('image: node:22');
  });
  test('no shrk binary and no shrk script: no scaffold, with the reason', () => {
    const root = makeRepoFixture('npm', { shrkBin: false });
    const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('CI cannot run shrk here');
  });
  test('two lockfiles: no scaffold', () => {
    const root = makeRepoFixture('npm', { files: { 'bun.lock': '' } });
    const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('packageManager');
  });
});

describe('N4 impact review commands quote the file argument', () => {
  test('a file with a space and a semicolon is one shell word', async () => {
    const root = npmRepo();
    writeFileSync(join(root, 'src', 'we ird;x.ts'), 'export {};\n');
    const inspection = await inspectSharkcraft({ cwd: root });
    const impact = await analyzeImpact(inspection, { files: ['src/we ird;x.ts'] } as never);
    const review = impact.suggestedReviewCommands.join('\n');
    expect(review).toContain("shrk impact 'src/we ird;x.ts'");
    expect(review).toContain("shrk owners impact --files 'src/we ird;x.ts'");
  });
});

describe('N3 CI scaffold without a manager', () => {
  test('no lockfile and no packageManager field: no scaffold, with the reason', () => {
    const root = makeRepoFixture('npm', { files: {} });
    rmSync(join(root, 'package-lock.json'));
    const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('no lockfile or packageManager field');
  });
});

describe('C2 the missing-node-modules diagnostic on every path', () => {
  test('recommend --from-error: a repository with no lockfile gets no install command and no prose under a command', async () => {
    const root = npmRepo();
    rmSync(join(root, 'package-lock.json'));
    const inspection = await inspectSharkcraft({ cwd: root });
    const ranked = await rankRecommendationCandidates(inspection, 'fix', { fromError: 'missing-node-modules: node_modules/ not found' });
    const diag = ranked.candidates.filter((c) => c.sourceId === 'missing-node-modules');
    expect(diag.length).toBeGreaterThan(0);
    for (const c of diag) {
      expect(c.command).not.toContain('install the dependencies');
      expect(c.command).toBe('shrk doctor');
      expect(c.why).toContain('nothing to run');
    }
    expect(ranked.nextCommand).not.toContain('install the dependencies');
  });

  test('with a lockfile the install command is the repository\'s own', async () => {
    const root = npmRepo();
    const inspection = await inspectSharkcraft({ cwd: root });
    const ranked = await rankRecommendationCandidates(inspection, 'fix', { fromError: 'missing-node-modules: node_modules/ not found' });
    expect(ranked.candidates.some((c) => c.command === `cd ${root} && npm install`)).toBe(true);
  });

  test('healing plan from a command failure keeps prose out of recommendedCommands', () => {
    const ws = inspectWorkspaceSync({ startDir: npmRepo({}) });
    const p = buildHealingPlanFromError('typecheck failed: tests failed', ws);
    expect(p.recommendedCommands.filter((c) => c.includes('nothing to run'))).toEqual([]);
    expect(p.notes.join('\n')).toContain('nothing to run');
  });
});

describe('N10 tests impact names the builder\'s reason', () => {
  test('an ambiguous manager is reported as ambiguous, not as a missing script', async () => {
    const root = npmRepo();
    writeFileSync(join(root, 'bun.lock'), '');
    const inspection = await inspectSharkcraft({ cwd: root });
    const whole = wholeSuiteTestCommand(inspection);
    expect(whole.nothingToRun).toContain('packageManager');
    expect(whole.nothingToRun).not.toContain('has no "test" script');
  });
});

describe('N11 command arrays hold commands only; reasons are a sibling field', () => {
  test('orchestration: validationCommands has no prose, validationNothingToRun carries the reasons', async () => {
    const inspection = await inspectSharkcraft({ cwd: npmRepo({}) });
    const plan = await buildAgentOrchestrationPlan('add a feature to a', inspection, {} as never);
    expect(plan.validationCommands).toEqual(['shrk release readiness']);
    expect(plan.validationNothingToRun?.join('\n')).toContain('typecheck: nothing to run');
    const validate = plan.phases.find((p) => p.id === 'validate')!;
    expect(validate.recommendedCommands.filter((c) => c.includes('nothing to run'))).toEqual([]);
    expect(validate.nothingToRun?.join('\n')).toContain('test: nothing to run');
    const text = renderOrchestrationText(plan);
    expect(text).not.toMatch(/\$ .*nothing to run/);
    expect(text).toContain('nothing to run —');
  });

  test('task decomposition: validationSuggestions has no prose', async () => {
    const inspection = await inspectSharkcraft({ cwd: npmRepo({}) });
    const d = decomposeTask(inspection, 'add a feature to a');
    expect(d.validationSuggestions.filter((c) => c.includes('nothing to run'))).toEqual([]);
    expect(d.validationNothingToRun?.length).toBeGreaterThan(0);
  });
});

describe('N12 one package-manager authority', () => {
  test('the repository map says unknown, not bun, when there is no evidence', async () => {
    const root = npmRepo();
    rmSync(join(root, 'package-lock.json'));
    const inspection = await inspectSharkcraft({ cwd: root });
    const map = await buildRepositoryMap(inspection);
    expect(map.rootSummary.packageManager).toBe('unknown (no lockfile or packageManager field)');
    const withLock = await buildRepositoryMap(await inspectSharkcraft({ cwd: npmRepo() }));
    expect(withLock.rootSummary.packageManager).toBe('npm');
  });
});

describe('N14 start-here and the CI runtime version', () => {
  test('start-here --flow release: the preflight is the repository\'s own script, or absent with its reason', () => {
    const withScript = inspectWorkspaceSync({ startDir: npmRepo({ 'release:preflight': 'node p.js' }) });
    const flow = buildStartHereReport('release', withScript).optionalFlows[0]!;
    expect(flow.commands.join('\n')).toContain('npm run release:preflight');
    expect(flow.nextCommand).toContain('npm run release:preflight');
    const bare = buildStartHereReport('release', inspectWorkspaceSync({ startDir: npmRepo({}) })).optionalFlows[0]!;
    expect(JSON.stringify(bare)).not.toContain('bun run');
    expect(JSON.stringify(bare)).not.toContain('<gate:');
    expect(bare.nothingToRun?.join('\n')).toContain('release-preflight: nothing to run');
    expect(bare.nextCommand.startsWith('shrk ')).toBe(true);
    // Without a workspace no gate command (and no token) is printed.
    expect(JSON.stringify(buildStartHereReport('release'))).not.toContain('<gate:');
  });

  test('the Bun version: a pinned packageManager wins, a text bun.lock needs 1.2, else 1.1', () => {
    const tc = (files: Record<string, string>, pm?: string) => {
      const root = makeRepoFixture('bun', { files });
      if (pm) writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', packageManager: pm, scripts: { test: 'true' } }));
      const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
      if (!r.ok) throw new Error(r.reason);
      return r.toolchain.githubSetup.join('\n');
    };
    expect(tc({}, 'bun@1.3.9')).toContain("bun-version: '1.3.9'");
    expect(tc({})).toContain("bun-version: '1.2.0'");
    const root = makeRepoFixture('bun');
    rmSync(join(root, 'bun.lock'));
    writeFileSync(join(root, 'bun.lockb'), '');
    const r = buildCiToolchain(inspectWorkspaceSync({ startDir: root }));
    expect(r.ok && r.toolchain.githubSetup.join('\n')).toContain("bun-version: '1.1.0'");
  });
});

describe('final round: schema pin, one-time wording, no raw token without a workspace', () => {
  test('the changed-preflight schema is v2, and the inventory says so', () => {
    expect(CHANGED_PREFLIGHT_SCHEMA).toBe('sharkcraft.changed-preflight/v2');
    const plan = planChangedPreflight({ projectRoot: '/x', changedFiles: [] });
    expect(plan.schema).toBe('sharkcraft.changed-preflight/v2');
    const entry = findSchemaInventoryEntry('sharkcraft.changed-preflight')!;
    expect(entry.currentVersion).toBe('v2');
    expect(entry.versions.find((v) => v.version === 'v1')?.status).toBe(SchemaStatus.Deprecated);
  });

  test('a pipeline step\'s reason reads once: "<step> (<gate>): <reason>"', () => {
    const ws = inspectWorkspaceSync({ startDir: npmRepo({}) });
    const r = expandPipelineCommands(
      { id: 'p', title: 'P', steps: [{ id: 'verify', type: 'command', cliCommands: ['<gate:typecheck>'] }] } as never,
      ws,
    );
    expect(r.nothingToRun).toHaveLength(1);
    expect(r.nothingToRun[0]).toMatch(/^verify \(typecheck\): package\.json has none of the scripts/);
    expect(r.nothingToRun[0]!.split('nothing to run').length - 1).toBe(0);
  });

  test('without a workspace a placeholder is dropped with its reason, never printed raw', () => {
    const e = expandConfiguredCommand('<gate:typecheck>', undefined);
    expect(e.entry).toBeUndefined();
    expect(e.nothingToRun[0]).toContain('no workspace was inspected');
    const entry = {
      id: 'k', title: 'K', type: 'rule', priority: 'high', tags: [], appliesWhen: [], scope: [], content: 'c',
      actionHints: { commands: [{ command: '<gate:test>' }, { command: 'shrk doctor' }], verificationCommands: ['<gate:typecheck>'] },
    } as never;
    const out = expandKnowledgeEntryCommands(entry, undefined) as unknown as { actionHints: { commands: { command: string }[]; verificationCommands: string[] } };
    expect(out.actionHints.commands.map((c) => c.command)).toEqual(['shrk doctor']);
    expect(out.actionHints.verificationCommands).toEqual([]);
  });
});
