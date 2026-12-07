import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDashboardApiServer } from '../dashboard/dashboard-api-server.ts';

function project(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'shrk-dashboard-ids-'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'fixture' }));
  mkdirSync(join(cwd, '.sharkcraft', 'sessions'), { recursive: true });
  // a directory next to the sessions store that looks like a session
  const sibling = join(cwd, '.sharkcraft', 'outside');
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, 'task.md'), 'SECRET-MARKER');
  writeFileSync(join(sibling, 'session.json'), JSON.stringify({ schema: 'sharkcraft.dev-session/v1', id: 'outside', task: 'SECRET-MARKER', plans: [], validations: [], reports: [], appliedPlans: [], warnings: [] }));
  return cwd;
}

describe('dashboard session ids', () => {
  test('the detail, report and event routes refuse an encoded traversal id', async () => {
    const cwd = project();
    const handle = await startDashboardApiServer({ cwd });
    try {
      const id = '..%2Foutside';
      for (const suffix of ['', '/events', '/report.html']) {
        const res = await fetch(`${handle.url}/api/sessions/${id}${suffix}`);
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain('SECRET-MARKER');
      }
    } finally {
      await handle.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
