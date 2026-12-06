import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salesforce-renewal-compatibility-'));
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'client'); vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});
async function connection() {
  const auth = await import('../src/auth.js');
  const accountId = 'jane+sales@example.com';
  auth.saveToken(accountId, { access_token: 'old-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
  const { getConnection } = await import('../src/client.js');
  return { conn: await getConnection(accountId), auth, accountId };
}

it.each([false, true])('refresh emits the complete provider response payload (coordinated %s)', async coordinated => {
  const bridge = new FakeBridge(directory);
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', coordinated ? bridge.statePath : '');
  const response = { access_token: 'fresh-access', refresh_token: 'rotated-refresh', instance_url: 'https://acme.salesforce.com',
    id: 'https://login.salesforce.com/id/org/user', issued_at: '1800000000000', signature: 'fixture-signature', token_type: 'Bearer', scope: 'api refresh_token' };
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : Promise.resolve(json(response)));
  const { conn, auth, accountId } = await connection();
  const refreshed = vi.fn(); conn.on('refresh', refreshed);
  await conn._refreshDelegate!.refresh(0);
  expect(refreshed).toHaveBeenCalledWith('fresh-access', response);
  if (coordinated) expect(bridge.calls[0].grant?.identity).toEqual({ provider: 'salesforce', relativePath: `credentials/${path.basename(auth.getTokenPath(accountId))}` });
});

it.each([
  [false, 'invalid_grant', 'refresh token revoked by the user'],
  [true, 'invalid_grant', 'refresh token revoked by the user'],
  [false, 'invalid_client', 'client credentials are invalid'],
  [true, 'invalid_client', 'client credentials are invalid'],
])('refresh retains provider error name and description (coordinated %s, %s)', async (coordinated, code, description) => {
  const bridge = new FakeBridge(directory);
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', coordinated ? bridge.statePath : '');
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init)
    : Promise.resolve(json({ error: code, error_description: description }, 400)));
  const { conn } = await connection();
  const initiated = conn._refreshDelegate!.refresh(0);
  const waiting = conn._refreshDelegate!.waitRefresh();
  // jsforce wraps the initiating caller's error; a waiting caller receives the original.
  await Promise.all([
    expect(initiated).rejects.toThrow(`Unable to refresh session due to: ${description}`),
    expect(waiting).rejects.toMatchObject({ name: code, message: description }),
  ]);
});

it.each(['', 'permit', 'legacy'])('an in-flight refresh preserves a replacement sign-in (%s)', async mode => {
  const bridge = new FakeBridge(directory); bridge.admission = mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  const { conn, auth, accountId } = await connection();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    auth.saveToken(accountId, { access_token: 'replacement-access', refresh_token: 'replacement-refresh',
      instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
    return json({ access_token: 'stale-access', refresh_token: 'stale-refresh' });
  });
  await expect(conn._refreshDelegate!.refresh(0)).rejects.toThrow();
  expect(auth.loadToken(accountId)?.refresh_token).toBe('replacement-refresh');
  expect(conn.accessToken).not.toBe('stale-access');
});

it.each([
  { identityUrl: 'malformed' },
  { identityUrl: 'http://login.salesforce.com/id/org/user' },
  { instanceUrl: 'http://acme.salesforce.com' },
])('refuses invalid coordinator URL metadata before saving (%j)', async metadata => {
  const bridge = new FakeBridge(directory); bridge.admission = 'current';
  Object.assign(bridge.current, metadata);
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => bridge.fetch(url, init));
  const { conn, auth, accountId } = await connection();
  await expect(conn._refreshDelegate!.refresh(0)).rejects.toThrow();
  expect(conn._refreshDelegate!.isRefreshing()).toBe(false);
  expect(auth.loadToken(accountId)?.refresh_token).toBe('old-refresh');
});

it('a throwing refresh listener rejects promptly and leaves no pending refresh', async () => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  vi.stubGlobal('fetch', async () => json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh' }));
  const { conn } = await connection();
  const listener = vi.fn(() => { throw new Error('fixture listener failure'); });
  conn.on('refresh', listener);
  await expect(conn._refreshDelegate!.refresh(0)).rejects.toThrow('could not be completed');
  expect(listener).toHaveBeenCalledTimes(1);
  expect(conn._refreshDelegate!.isRefreshing()).toBe(false);
});
