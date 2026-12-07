import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgentContract } from '../agent-contract.ts';
import { buildAgentOrchestrationPlan, OrchestrationMode } from '../agent-orchestration.ts';
import { prepareAgentTask } from '../agent-task-prep.ts';
import { exploreArea } from '../area-explore.ts';
import { buildDelegateAnalysisReport } from '../delegate-grounding.ts';
import { resolveFuzzyImpact } from '../fuzzy-impact.ts';
import { buildKnowledgeAuthoringPreview, KnowledgeAuthoringOperation } from '../knowledge-authoring.ts';
import { rankRecommendationCandidates } from '../recommendation-ranking.ts';
import { getTaskAwareRoleView, listRoleViews } from '../role-views.ts';
import { buildScaffoldCoverageReport } from '../scaffold-coverage.ts';
import { inspectSharkcraft } from '../sharkcraft-inspector.ts';
import { buildUncertaintySummary } from '../uncertainty.ts';
import { buildUniversalSearch } from '../universal-search.ts';
import { buildWhyReport } from '../why-file.ts';

/**
 * alpha.33 fix round 3: every inspector hint builder, with five hostile values.
 * Each `shrk ...` string in the output is run under /bin/sh with a stub `shrk`:
 * the value is ONE word, or it is the placeholder (or the command is absent), and
 * nothing is created.
 */
const VALUES = {
  quote: 'x" ; touch PWN ; "',
  subst: '$(touch PWN)',
  newline: 'x\ntouch PWN\n',
  dash: '-touch PWN',
  backtick: 'x`touch PWN`',
} as const;

let root = '';
let inspection: Awaited<ReturnType<typeof inspectSharkcraft>>;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'shrk-a33-hint-table-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  for (const value of Object.values(VALUES)) {
    mkdirSync(join(root, 'src', value), { recursive: true });
    writeFileSync(join(root, 'src', value, 'a.ts'), 'export {};\n');
  }
  inspection = await inspectSharkcraft({ cwd: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every command in the strings of `value`: a whole string, a line, or a backtick span that starts `shrk <verb>`. */
function commandsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const raw of value.split('\n')) {
      const line = raw.trim().replace(/^(?:[$-]|\d+\.)\s+/, '');
      if (/^shrk [a-z]/.test(line)) out.push(line);
      for (const m of raw.matchAll(/`(shrk [a-z][^`]*)`/g)) out.push(m[1]!);
    }
  } else if (Array.isArray(value)) for (const v of value) commandsIn(v, out);
  else if (value && typeof value === 'object') {
    // Forbidden-action lists name commands NOT to run: prose, not a hint.
    for (const [k, v] of Object.entries(value)) if (!/forbidden/i.test(k)) commandsIn(v, out);
  }
  return out;
}

function argvOf(command: string): string[] {
  const runnable = command.replace(/<[A-Za-z][A-Za-z -]*>/g, 'PH').replace(/\s#\s.*$/, '');
  const res = spawnSync('/bin/sh', ['-c', `shrk() { printf '%s\\0' "$@"; }; jq() { :; }; ${runnable}`], { cwd: root, encoding: 'utf8' });
  expect(`${command} => status ${res.status} ${res.stderr}`).toContain('status 0');
  const parts = res.stdout.split('\0');
  parts.pop();
  return parts;
}

function check(output: unknown): void {
  const cmds = commandsIn(output);
  for (const cmd of cmds) {
    expect(cmd.includes('\n')).toBe(false);
    const argv = argvOf(cmd);
    for (const word of argv) {
      // the hostile text is never split across words: where it appears it is whole inside one word
      if (word.includes('PWN')) expect(word.includes('touch PWN') ? 'one word' : `split in ${cmd}`).toBe('one word');
    }
  }
  expect(existsSync(join(root, 'PWN'))).toBe(false);
}

const ENTRIES = (v: string) => [
  { id: 'some.id', title: 'S', type: 'knowledge', content: 'c', tags: [] },
  { id: 'other', title: 'O', type: 'knowledge', content: 'c', tags: [], related: ['some.id'] },
  { id: v, title: 'V', type: 'knowledge', content: 'c', tags: [] },
];

type Builder = (value: string) => unknown | Promise<unknown>;
const BUILDERS: Record<string, Builder> = {
  'agent-contract (allowed, next)': (v) => buildAgentContract(v, inspection),
  'agent-contract ai-agent': (v) => buildAgentContract(v, inspection, { role: 'ai-agent' } as never),
  'agent-orchestration conservative': (v) => buildAgentOrchestrationPlan(v, inspection, { mode: OrchestrationMode.Conservative, riskAware: true }),
  'agent-orchestration aggressive': (v) => buildAgentOrchestrationPlan(v, inspection, { mode: OrchestrationMode.Aggressive }),
  'agent-task-prep': (v) => prepareAgentTask(inspection, v),
  'area-explore': (v) => exploreArea({ inspection, path: `src/${v}` }),
  'delegate-grounding (riskTask)': (v) =>
    buildDelegateAnalysisReport({
      recipeId: 'r', groundedOn: 'g', provider: 'p', generatedAt: 'now', task: v,
      facts: { entities: [] },
      crossCheck: { findings: [{ message: v, grounded: true, refs: [], unverifiedRefs: [] }], groundedCount: 0, unverifiedCount: 0 },
      escalateTo: 'patch',
    } as never),
  'fuzzy-impact (no match, deep)': (v) => resolveFuzzyImpact(inspection, v),
  'knowledge-authoring --reason': (v) =>
    [
      buildKnowledgeAuthoringPreview(
        { operation: KnowledgeAuthoringOperation.Remove, id: 'some.id', reason: v, forcePreview: false } as never,
        { entries: ENTRIES(v), declaredXrefs: undefined } as never,
      ),
      buildKnowledgeAuthoringPreview(
        { operation: KnowledgeAuthoringOperation.Add, id: v, title: 't', content: 'c', tags: [], type: 'knowledge' } as never,
        { entries: ENTRIES(v), declaredXrefs: undefined } as never,
      ),
    ],
  'recommendation-ranking (shrk task, grounding)': async (v) => [await rankRecommendationCandidates(inspection, v), await rankRecommendationCandidates(inspection, `plan the ${v}`)],
  'role-views': async (v) => Promise.all(listRoleViews().map((r) => getTaskAwareRoleView(r.role as string, v, inspection))),
  'scaffold-coverage': (v) => buildScaffoldCoverageReport(inspection, { task: v }),
  'uncertainty (brief fallback)': (v) =>
    buildUncertaintySummary({ task: v, relevantTemplates: [], recommendedPipelines: [], relevantPaths: [], verificationCommands: [] } as never),
  'universal-search (fallback, nextSuggestions)': (v) => buildUniversalSearch(inspection, v),
  'why-file (missing path, impact)': (v) => buildWhyReport({ inspection, projectRoot: root, target: v }),
};

describe('inspector hint builders print hostile text safely', () => {
  for (const [builderName, build] of Object.entries(BUILDERS)) {
    for (const [name, value] of Object.entries(VALUES)) {
      test(`${builderName}: ${name}`, async () => {
        const output = await build(value);
        check(output);
        if (name === 'quote') expect(commandsIn(output).filter((c) => c.includes('PWN')).length).toBeGreaterThan(0);
      });
    }
  }

  test('the table finds commands (it is not vacuous)', async () => {
    const out = await buildUniversalSearch(inspection, 'zzz unmatched query');
    expect(commandsIn(out).length).toBeGreaterThan(0);
    expect(commandsIn(await buildAgentContract('add a field', inspection)).length).toBeGreaterThan(0);
  });
});
