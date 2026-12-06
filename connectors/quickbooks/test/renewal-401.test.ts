import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quickbooks-renewal-401-'));
  vi.stubEnv('QUICKBOOKS_CLIENT_ID', 'client');
  vi.stubEnv('QUICKBOOKS_CLIENT_SECRET', 'fixture');
  vi.stubEnv('QUICKBOOKS_REFRESH_TOKEN', 'old-refresh');
  vi.stubEnv('QUICKBOOKS_REALM_ID', '123');
  vi.stubEnv('QUICKBOOKS_ENVIRONMENT', 'production');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('names the rejected access token and sends the next API call with a fresh token', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    if (new URL(url).hostname === 'quickbooks.api.intuit.com' && !new URL(url).pathname.endsWith('/token')) {
      return new Headers(init?.headers).get('authorization') === 'Bearer fresh-access'
        ? json({ results: [] }) : json({}, 401);
    }
    return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' });
  });
  const { qboFetch } = await import('../src/client.js');
  const call = () => qboFetch('/companyinfo/123');
  await expect(call()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  await expect(call()).resolves.toEqual({ results: [] });
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual([undefined, bridge.current.accessToken]);
});
