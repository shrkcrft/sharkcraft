import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { docPathReferenceResolves } from '../contradictions.ts';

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

  test('V6.5: a path that leaves the repository never resolves; absolute paths never resolve', () => {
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
});
