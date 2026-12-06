import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildContradictionReport, docPathReferenceResolves } from '../contradictions.ts';
import { inspectSharkcraft } from '../sharkcraft-inspector.ts';

/** alpha.33 WP6 — AD-8: the precedence for a path a document names (V6.1–V6.5). */

function tree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-contra-'));
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), 'x');
  }
  return root;
}

describe('alpha.33 contradiction path precedence (AD-8)', () => {
  test('V6.1: a path at the root only resolves', () => {
    const root = tree(['docs/guide.md', 'libs/a/src/x.ts']);
    try {
      expect(docPathReferenceResolves('libs/a/src/x.ts', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V6.2: beside only, first segment absent at the root, resolves beside the document', () => {
    const root = tree(['docs/guide.md', 'docs/notes/a.md']);
    try {
      expect(docPathReferenceResolves('notes/a.md', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V6.3: beside only, first segment present at the root — a finding (a local file never hides a root reference)', () => {
    const root = tree(['docs/guide.md', 'docs/libs/a.md', 'libs/other.ts']);
    try {
      expect(docPathReferenceResolves('libs/a.md', join(root, 'docs/guide.md'), root)).toBe(false);
      // Stating the intent resolves it.
      expect(docPathReferenceResolves('./libs/a.md', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V6.4: both — the root wins; neither — a finding', () => {
    const root = tree(['docs/guide.md', 'docs/src/a.ts', 'src/a.ts']);
    try {
      expect(docPathReferenceResolves('src/a.ts', join(root, 'docs/guide.md'), root)).toBe(true);
      expect(docPathReferenceResolves('src/missing.ts', join(root, 'docs/guide.md'), root)).toBe(false);
      expect(docPathReferenceResolves('nothere/x.md', join(root, 'docs/guide.md'), root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('V6.5: a path that leaves the repository never resolves; an absolute system path is not a repository file', () => {
    const root = tree(['docs/guide.md']);
    const outside = mkdtempSync(join(tmpdir(), 'shrk-a33-outside-'));
    try {
      writeFileSync(join(outside, 'secret.md'), 'x');
      const rel = join('..', '..', '..', 'outside.md');
      expect(docPathReferenceResolves('../../../outside', join(root, 'docs/guide.md'), root)).toBe(false);
      expect(docPathReferenceResolves(rel, join(root, 'docs/guide.md'), root)).toBe(false);
      expect(docPathReferenceResolves(join(outside, 'secret.md'), join(root, 'docs/guide.md'), root)).toBe(false);
      // `./` and `../` stay beside the document, and inside the repository.
      expect(docPathReferenceResolves('../docs/guide.md', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a root-relative link (`/docs/x.md`) resolves at the root only', () => {
    const root = tree(['docs/guide.md', 'docs/other.md', 'docs/docs/beside.md']);
    try {
      const doc = join(root, 'docs/guide.md');
      expect(docPathReferenceResolves('/docs/other.md', doc, root)).toBe(true);
      expect(docPathReferenceResolves('/docs/beside.md', doc, root)).toBe(false);
      expect(docPathReferenceResolves('/etc/hosts', doc, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a directory whose name starts with `..` is inside the repository', () => {
    const root = tree(['docs/guide.md', '..hidden/x.md']);
    try {
      expect(docPathReferenceResolves('../..hidden/x.md', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a symbolic link out of the repository never resolves', () => {
    const root = tree(['docs/guide.md']);
    const outside = mkdtempSync(join(tmpdir(), 'shrk-a33-outside-'));
    try {
      writeFileSync(join(outside, 'secret.md'), 'x');
      symlinkSync(outside, join(root, 'docs', 'link'));
      expect(docPathReferenceResolves('./link/secret.md', join(root, 'docs/guide.md'), root)).toBe(false);
      // A link that stays inside the repository still resolves.
      symlinkSync(join(root, 'docs'), join(root, 'docs-alias'));
      expect(docPathReferenceResolves('docs-alias/guide.md', join(root, 'docs/guide.md'), root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('through the report: suffixes, `./`-only refs, both forms on one line', async () => {
    const root = tree(['docs/x.ts', 'docs/libs/x/a.md', 'libs/other.ts', 'docs/other.md']);
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      writeFileSync(
        join(root, 'docs', 'guide.md'),
        [
          '# Guide',
          'A located sibling: `./x.ts:12`.',
          'Both forms: `./libs/x/a.md` and `libs/x/a.md`.',
          'Both missing: `./libs/x/b.md` and `libs/x/b.md`.',
          'Reversed: `libs/x/c.md` and `./libs/x/c.md`.',
          'A lone stated form: `./gone.md`.',
          'Root-relative: `/docs/other.md`.',
          'Only dots: `./` and `../`.',
        ].join('\n'),
      );
      const inspection = await inspectSharkcraft({ cwd: root });
      const report = buildContradictionReport({ inspection });
      const missing = report.findings
        .filter((f) => f.kind === 'missing-path' && f.source === join('docs', 'guide.md'))
        .map((f) => ({ line: f.line, id: f.id, message: f.message }));
      expect(missing).toEqual([
        // `./libs/x/a.md` exists beside the document; the root form does not
        // exist at the root, and the first form does not hide it.
        { line: 3, id: 'missing-path:docs/guide.md:3:libs/x/a.md', message: 'Doc references missing path `libs/x/a.md`.' },
        // Both forms missing: two findings, told apart by the stated form.
        { line: 4, id: 'missing-path:docs/guide.md:4:./libs/x/b.md', message: 'Doc references missing path `./libs/x/b.md`.' },
        { line: 4, id: 'missing-path:docs/guide.md:4:libs/x/b.md', message: 'Doc references missing path `libs/x/b.md`.' },
        // The other order on one line: the same ids (the id does not depend on order).
        { line: 5, id: 'missing-path:docs/guide.md:5:libs/x/c.md', message: 'Doc references missing path `libs/x/c.md`.' },
        { line: 5, id: 'missing-path:docs/guide.md:5:./libs/x/c.md', message: 'Doc references missing path `./libs/x/c.md`.' },
        // A `./` form alone on its line keeps the bare id (stable ids).
        { line: 6, id: 'missing-path:docs/guide.md:6:gone.md', message: 'Doc references missing path `./gone.md`.' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
