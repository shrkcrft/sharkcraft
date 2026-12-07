import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDevSession } from '@shrkcrft/inspector';
import { hostHeaderAllowed } from '../dashboard/host-header-allowed.ts';
import { startDashboardApiServer } from '../dashboard/dashboard-api-server.ts';
import { startLiveSessionServer } from '../dashboard/live-session-server.ts';

/** Both local servers answer only a Host header that names them; anything else is a bare 403. */

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function project(): { cwd: string; id: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'shrk-host-header-'));
  roots.push(cwd);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'fixture' }));
  const id = '20260101T000000Z-test';
  const dir = join(cwd, '.sharkcraft', 'sessions', id);
  mkdirSync(join(dir, 'plans'), { recursive: true });
  mkdirSync(join(dir, 'reports'), { recursive: true });
  writeFileSync(
    join(dir, 'session.json'),
    JSON.stringify({
      schema: 'sharkcraft.dev-session/v1', id, task: 't', createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), phase: 'started', projectRoot: cwd, selectedPipeline: null,
      plans: [], validations: [], reports: [], appliedPlans: [], nextAction: null, warnings: [],
    }),
  );
  writeFileSync(join(dir, 'intent.md'), '# task\n');
  return { cwd, id };
}

/** Raw request so the Host header is exactly what is given (or absent). */
function status(port: number, path: string, host: string | null, method = 'GET'): Promise<{ code: number; body: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    let data = '';
    s.on('data', (d) => (data += d.toString()));
    s.on('error', reject);
    s.on('close', () => resolve({ code: Number(/^HTTP\/1\.[01] (\d+)/.exec(data)?.[1]), body: data.split('\r\n\r\n')[1] ?? '' }));
    s.write(`${method} ${path} HTTP/1.0\r\n${host === null ? '' : `Host: ${host}\r\n`}\r\n`);
  });
}

async function check(port: number, path: string, sse: string): Promise<void> {
  for (const h of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    expect({ h, code: (await status(port, path, h)).code }).toEqual({ h, code: 200 });
  }
  for (const h of [`evil.example:${port}`, `localhost:${port + 1}`, 'localhost', `127.0.0.1.evil.example:${port}`, `localhost.:${port}`, null]) {
    const r = await status(port, path, h);
    expect({ h, code: r.code, body: r.body }).toEqual({ h, code: 403, body: '' });
  }
  // HEAD and the SSE route answer the same: a loopback Host is served, a foreign one is refused.
  expect((await status(port, path, `localhost:${port}`, 'HEAD')).code).toBe(200);
  expect((await status(port, path, `evil.example:${port}`, 'HEAD')).code).toBe(403);
  const refused = await status(port, sse, `evil.example:${port}`);
  expect({ code: refused.code, body: refused.body }).toEqual({ code: 403, body: '' });
  const missing = await status(port, sse, null);
  expect(missing.code).toBe(403);
}

describe('Host header check', () => {
  test('the dashboard API server', async () => {
    const { cwd, id } = project();
    const handle = await startDashboardApiServer({ cwd });
    try {
      await check(handle.port, '/api/health', `/api/sessions/${id}/events`);
    } finally {
      await handle.close();
    }
  });

  test('the live session server', async () => {
    const { cwd, id } = project();
    const load = scanDevSession(cwd, id)!;
    const handle = await startLiveSessionServer({ cwd, load, live: true });
    try {
      await check(handle.port, '/', '/events');
    } finally {
      await handle.close();
    }
  });
});

describe('hostHeaderAllowed', () => {
  const req = (host?: string): never => ({ headers: host === undefined ? {} : { host } }) as never;
  test('accepts the bound host at the server port, as well as loopback', () => {
    expect(hostHeaderAllowed(req('192.0.2.5:4567'), '192.0.2.5', 4567)).toBe(true);
    expect(hostHeaderAllowed(req('[2001:db8::1]:4567'), '2001:db8::1', 4567)).toBe(true);
    expect(hostHeaderAllowed(req('192.0.2.5:4568'), '192.0.2.5', 4567)).toBe(false);
    expect(hostHeaderAllowed(req('192.0.2.5:4567'), '127.0.0.1', 4567)).toBe(false);
    expect(hostHeaderAllowed(req(), '127.0.0.1', 4567)).toBe(false);
    expect(hostHeaderAllowed(req('localhost:4567'), 'LocalHost', 4567)).toBe(true);
    expect(hostHeaderAllowed(req('localhost.:4567'), 'localhost', 4567)).toBe(false);
    expect(hostHeaderAllowed(req('Example.test:4567'), 'EXAMPLE.test', 4567)).toBe(true);
  });
});
