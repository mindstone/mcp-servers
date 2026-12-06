import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('persists a client_credentials refresh token even with a coordinator configured', async () => {
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workday-client-grant-'));
  try {
    const bridge = new FakeBridge(directory);
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
    vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
    vi.stubEnv('WORKDAY_REFRESH_TOKEN', '');
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:')
      ? bridge.fetch(url, init) : Promise.resolve(json({ access_token: 'fresh-access', refresh_token: 'client-grant-refresh', expires_in: 3600, token_type: 'Bearer' })));
    const auth = await import('../src/auth.js');
    auth.setHost('wd5-services1.workday.com'); auth.setTenant('acme');
    auth.setClientId('client'); auth.setClientSecret('fixture');
    auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
    expect(await auth.getAccessToken()).toBe('fresh-access');
    expect(auth.getRefreshToken()).toBe('client-grant-refresh');
    await vi.waitFor(() => expect(bridge.saves).toEqual(['client-grant-refresh']));
    expect(bridge.calls).toEqual([]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it('client_credentials bypasses the configured coordinator', async () => {
  vi.resetModules();
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '/fixture-coordinator-must-not-be-read');
  const provider = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ access_token: 'fresh-access',
    expires_in: 3600, token_type: 'Bearer' })));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const result = await auth.requestToken({ host: 'wd5-services1.workday.com', tenant: 'acme',
    clientId: 'client', clientSecret: 'fixture' });
  expect(result).toMatchObject({ ok: true, token: { access_token: 'fresh-access' } });
  expect(provider).toHaveBeenCalledTimes(1);
  expect(new URLSearchParams(String(provider.mock.calls[0][1]?.body)).get('grant_type')).toBe('client_credentials');
});
