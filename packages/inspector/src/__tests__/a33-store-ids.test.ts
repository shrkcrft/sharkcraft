import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printableBundleNextAction, type IFeatureBundle } from '../feature-bundle.ts';
import { readFeatureBundle } from '../feature-bundle.ts';
import { knowledgeRenameCommand } from '../knowledge-rename-command.ts';
import { KnowledgeRenameVerb } from '../knowledge-rename-verb.ts';
import { plainStoredCommand } from '../plain-stored-command.ts';
import { safeStoreChild } from '../safe-store-id.ts';
import { computeDevNextAction, diffDevSessions, listDevSessionsDetailed, scanDevSession } from '../dev-session.ts';
import { renderDevSessionHtml } from '../dev-session-html.ts';
import { renderDevSessionFinalReport } from '../dev-session-report.ts';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'shrk-a33-inspector-store-'));
  mkdirSync(join(dir, '.sharkcraft', 'sessions', 'ok'), { recursive: true });
  mkdirSync(join(dir, '.sharkcraft', 'bundles'), { recursive: true });
  mkdirSync(join(dir, 'outside'), { recursive: true });
  writeFileSync(join(dir, 'outside', 'bundle.json'), '{"id":"o"}');
  symlinkSync(join(dir, 'outside'), join(dir, '.sharkcraft', 'sessions', 'link'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('safeStoreChild', () => {
  const root = () => join(dir, '.sharkcraft', 'sessions');
  test('refuses an id that is not one path segment, and a symlink out of the store', () => {
    for (const id of ['', '.', '..', '../outside', 'a/b', 'a\\b', 'a\0b', 'link']) expect(safeStoreChild(root(), id)).toBeNull();
  });
  test('accepts a plain directory and a name that does not exist yet', () => {
    expect(safeStoreChild(root(), 'ok')).toBe(join(root(), 'ok'));
    expect(safeStoreChild(root(), 'new-one')).toBe(join(root(), 'new-one'));
  });
  test('scanDevSession and readFeatureBundle read nothing for such an id', () => {
    expect(scanDevSession(dir, '../../outside')).toBeNull();
    expect(scanDevSession(dir, 'link')).toBeNull();
    expect(readFeatureBundle(dir, '../../outside')).toBeNull();
  });
});

describe('a stored command', () => {
  const bundle = (nextAction: string | null, id = 'b1'): IFeatureBundle => ({ id, nextAction }) as unknown as IFeatureBundle;
  test('printableBundleNextAction echoes only the command built at creation', () => {
    expect(printableBundleNextAction(bundle('shrk bundle plan b1'))).toBe('shrk bundle plan b1');
    expect(printableBundleNextAction(bundle('shrk bundle plan b1; touch PWN'))).toBe('shrk bundle show b1');
    expect(printableBundleNextAction(bundle(null, 'a; b'))).toBe("shrk bundle show 'a; b'");
  });
  test('plainStoredCommand shows plain commands only', () => {
    expect(plainStoredCommand('shrk bundle plan b1 --all-suggested')).not.toBeNull();
    expect(plainStoredCommand("shrk task 'add a field' --json")).not.toBeNull();
    expect(plainStoredCommand('shrk context --task "<task>"')).not.toBeNull();
    for (const bad of ['shrk x; touch PWN', 'shrk x $(touch PWN)', 'shrk x `y`', 'shrk x\nrm', "shrk x 'a'b'", 'rm -rf /', 'shrk x | sh', 'shrk x > f']) {
      expect(plainStoredCommand(bad)).toBeNull();
    }
  });
});

describe('knowledge rename display', () => {
  test('a path with a control, bidi or invisible character prints the placeholder; a plain one is quoted', () => {
    for (const bad of ['a\u001b[2Kb.ts', 'a\u202eb.ts', 'a\u200bb.ts', 'a\nb.ts']) {
      expect(knowledgeRenameCommand(KnowledgeRenameVerb.RenameFile, bad, 'new.ts')).toBe('shrk knowledge rename-file <old-path> new.ts');
    }
    expect(knowledgeRenameCommand(KnowledgeRenameVerb.RenameFile, 'a b.ts', 'c.ts')).toBe("shrk knowledge rename-file 'a b.ts' c.ts");
    expect(knowledgeRenameCommand(KnowledgeRenameVerb.RenameFile, '-x.ts', 'c.ts')).toBe('shrk knowledge rename-file -- -x.ts c.ts');
  });
});

describe('readers of a session show the recomputed next command, never the stored one', () => {
  const STORED = 'shrk dev plan s2; touch PWN; #';
  let proj = '';
  beforeAll(() => {
    proj = mkdtempSync(join(tmpdir(), 'shrk-a33-readers-'));
    for (const id of ['s2', 's3']) {
      const d = join(proj, '.sharkcraft', 'sessions', id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'task.md'), '# t\n');
      writeFileSync(
        join(d, 'session.json'),
        JSON.stringify({ schema: 'sharkcraft.dev-session/v1', id, task: 't', phase: 'started', nextAction: STORED, plans: [], reports: [], validations: [], appliedPlans: [], warnings: [], selectedTemplates: [], selectedPipeline: null, createdAt: 'a', updatedAt: 'b', projectRoot: proj }),
      );
    }
  });
  afterAll(() => rmSync(proj, { recursive: true, force: true }));

  test('listDevSessionsDetailed', () => {
    const items = listDevSessionsDetailed(proj);
    expect(items.length).toBe(2);
    for (const it of items) {
      expect(it.nextAction).toBe(`shrk dev plan ${it.id}`);
      expect(JSON.stringify(it)).not.toContain('touch PWN');
    }
  });

  test('diffDevSessions', () => {
    const a = scanDevSession(proj, 's2')!;
    const b = scanDevSession(proj, 's3')!;
    expect(JSON.stringify(diffDevSessions(a, b))).not.toContain('touch PWN');
  });

  test('dev-session html and final report fall back to the recomputed command', () => {
    const load = scanDevSession(proj, 's2')!;
    for (const out of [renderDevSessionHtml(load), renderDevSessionFinalReport(load)]) {
      expect(out).not.toContain('touch PWN');
      expect(out).toContain('shrk dev plan s2');
    }
  });

  test('a reviewed plan whose file name is not one shell word: no apply command, a reason', () => {
    const d = join(proj, '.sharkcraft', 'sessions', 's2', 'plans');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'a`b.json'), '{}');
    mkdirSync(join(proj, '.sharkcraft', 'sessions', 's2', 'reports'), { recursive: true });
    writeFileSync(join(proj, '.sharkcraft', 'sessions', 's2', 'reports', 'plan-review-a`b.json'), '{}');
    const next = computeDevNextAction(scanDevSession(proj, 's2')!);
    expect(next.command).not.toContain('shrk apply');
    expect(next.reason).toContain('cannot be one shell word');
  });
});
