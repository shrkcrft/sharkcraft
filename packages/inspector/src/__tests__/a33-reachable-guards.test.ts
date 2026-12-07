import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFixPreview, FixKind } from '../fix-preview.ts';
import { renderDevSessionHtml } from '../dev-session-html.ts';
import { scanDevSession } from '../dev-session.ts';
import { buildKnowledgeAuthoringPreview, KnowledgeAuthoringOperation } from '../knowledge-authoring.ts';
import { inspectSharkcraft } from '../sharkcraft-inspector.ts';
import { buildTaskPacket } from '../task-packet.ts';

/** alpha.33 round 6: template ids and session ids are repo text; a plain value prints the quoted word. */
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function projectWithTemplates(templates: string): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-insp-guards-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx' }));
  mkdirSync(join(root, 'sharkcraft'));
  writeFileSync(join(root, 'sharkcraft', 'sharkcraft.config.ts'), "export default { projectName: 'fx', templateFiles: ['templates.ts'] };\n");
  writeFileSync(join(root, 'sharkcraft', 'templates.ts'), templates);
  return root;
}

const widget = (idLiteral: string): string =>
  `export default [{ id: ${idLiteral}, name: 'Widget', description: 'Create a widget component', category: 'ui', tags: ['widget', 'component'], scope: ['src'], appliesWhen: ['create a widget'], variables: [{ name: 'name', description: 'n', required: true, type: 'string' }], targetPath: 'src/{{name}}.ts', content: 'export {};' }];\n`;
const driftTemplate = (idLiteral: string): string =>
  `export default [{ id: ${idLiteral}, name: 'W', description: 'd', category: 'ui', tags: [], scope: [], appliesWhen: [], variables: [], changes: () => [{ targetPath: 'src/index.ts', operation: { kind: 'export', from: './x' } }] }];\n`;

const BAD_IDS = { backtick: "'wid`get'", newline: "'wid\\nget'" } as const;

describe('task packet: the suggested generation for a template id from repo data', () => {
  for (const [name, literal] of Object.entries(BAD_IDS)) {
    test(`a ${name} in the template id: no apply command, placeholders in the dry-run command`, async () => {
      const insp = await inspectSharkcraft({ cwd: projectWithTemplates(widget(literal)) });
      const gen = buildTaskPacket(insp, 'create a widget component').suggestedGen;
      expect(gen).toBeDefined();
      expect(gen!.applyCommand).toBeUndefined();
      expect(gen!.dryRunCommand).toContain('shrk gen "<id>" <name>');
      expect(gen!.dryRunCommand.includes('\n')).toBe(false);
    });
  }

  test('a plain id with a space: the quoted word in both commands', async () => {
    const insp = await inspectSharkcraft({ cwd: projectWithTemplates(widget("'a b'")) });
    const gen = buildTaskPacket(insp, 'create a widget component').suggestedGen!;
    expect(gen.applyCommand).toBe("shrk apply ./.sharkcraft/plans/'a b'.json --verify-signature  # human-approved only");
    expect(gen.dryRunCommand).toBe("shrk gen 'a b' <name> --var name=<name> --dry-run --save-plan ./.sharkcraft/plans/'a b'.json");
  });
});

describe('fix preview (template drift): --write-preview is left out for a template id that is not one word', () => {
  for (const [name, literal] of Object.entries(BAD_IDS)) {
    test(`a ${name} in the template id`, async () => {
      const insp = await inspectSharkcraft({ cwd: projectWithTemplates(driftTemplate(literal)) });
      const fix = buildFixPreview(insp, { kinds: [FixKind.TemplateDrift] }).suggestions[0]!;
      expect(fix).toBeDefined();
      for (const c of fix.nextCommands) {
        expect(c).not.toMatch(/--write-preview/);
        expect(c.includes('\n')).toBe(false);
      }
      expect(fix.nextCommands[0]).toBe('shrk templates get "<id>"');
    });
  }

  test('a plain id with a space: both commands carry the quoted word', async () => {
    const insp = await inspectSharkcraft({ cwd: projectWithTemplates(driftTemplate("'a b'")) });
    const fix = buildFixPreview(insp, { kinds: [FixKind.TemplateDrift] }).suggestions[0]!;
    expect(fix.nextCommands).toContain("shrk templates get 'a b'");
    expect(fix.nextCommands).toContain("shrk fix preview --template-drift --target 'a b' --write-preview");
  });
});

describe('dev session html: the apply commands', () => {
  function session(id: string): ReturnType<typeof scanDevSession> {
    const root = mkdtempSync(join(tmpdir(), 'shrk-a33-html-'));
    roots.push(root);
    mkdirSync(join(root, '.sharkcraft', 'sessions', id), { recursive: true });
    writeFileSync(join(root, '.sharkcraft', 'sessions', id, 'task.md'), '# t\n');
    return scanDevSession(root, id);
  }

  test('a plain id with a space: the session-aware command carries the quoted word', () => {
    const html = renderDevSessionHtml(session('a b')!);
    expect(html).toMatch(/shrk apply \.sharkcraft\/sessions\/(?:'|&#39;)a b(?:'|&#39;)\/plans\/&lt;plan&gt;\.json --session (?:'|&#39;)a b(?:'|&#39;) --verify-signature/);
  });

  test('an id with a backtick: no apply command at all', () => {
    const html = renderDevSessionHtml(session('a`b')!);
    expect(html).not.toContain('shrk apply');
    expect(html).not.toContain('undefined');
  });
});

describe('knowledge removal preview: the --reason word', () => {
  const entries = (): never =>
    [
      { id: 'some.id', title: 'S', type: 'knowledge', content: 'c', tags: [] },
      { id: 'other', title: 'O', type: 'knowledge', content: 'c', tags: [], related: ['some.id'] },
    ] as never;
  const preview = (reason: string): readonly string[] =>
    buildKnowledgeAuthoringPreview(
      { operation: KnowledgeAuthoringOperation.Remove, id: 'some.id', reason, forcePreview: false } as never,
      { entries: entries(), declaredXrefs: undefined } as never,
    ).nextCommands ?? [];

  test('a plain reason with a space: the quoted word on both commands', () => {
    const cmds = preview('a b');
    expect(cmds).toContain("shrk knowledge update some.id --mark-deprecated --reason 'a b'");
    expect(cmds).toContain("shrk knowledge remove some.id --force-preview --reason 'a b'");
  });

  test('a reason with a line break: the placeholder', () => {
    const cmds = preview('a\nb');
    expect(cmds).toContain('shrk knowledge update some.id --mark-deprecated --reason "<why>"');
    expect(cmds).toContain('shrk knowledge remove some.id --force-preview --reason "<why>"');
  });
});
