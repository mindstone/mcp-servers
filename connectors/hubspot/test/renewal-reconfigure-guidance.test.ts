import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-reconfigure-guidance-'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});


async function guidance(mode: string, failure: 'rejected' | 'timeout' | 'outage') {
  vi.resetModules();
  const bridge = new FakeBridge(directory); bridge.admission = mode === 'rejected' ? 'needs_re_sign_in' : mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  vi.stubEnv('HUBSPOT_CONFIG_DIR', directory);
  vi.stubEnv('HUBSPOT_CLIENT_ID', 'client'); vi.stubEnv('HUBSPOT_CLIENT_SECRET', 'fixture');
  vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', 'jane@example.com'); vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '0');
  const { getAccountManager } = await import('../src/modules/accounts/manager.js');
  await getAccountManager().saveToken('jane@example.com', { access_token: 'old-access', refresh_token: 'same-refresh',
    expires_at: 1, user: 'jane@example.com', hub_id: 1, schemaVersion: 1 });
  const provider = vi.fn(async () => {
    if (failure === 'timeout') throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' });
    return json({ error: failure === 'rejected' ? 'invalid_grant' : 'server_error' }, failure === 'rejected' ? 400 : 503);
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider());
  const { getHubSpotClientAsync } = await import('../src/api/hubspot-client.js');
  const { parseHubSpotError } = await import('../src/utils/error-parser.js');
  const tool = async () => {
    try { await getHubSpotClientAsync('jane@example.com'); return {}; }
    catch (error) { return parseHubSpotError(error, { operation: 'test' }); }
  };
  const first = await tool(); const second = await tool();
  if (failure === 'rejected') expect(provider).toHaveBeenCalledTimes(mode === 'rejected' ? 0 : mode === 'permit' ? 2 : 1);
  return { first, second };
}

it.each(['legacy', 'permit', 'rejected'])('%s keeps direct reconnect tool guidance', async mode => {
  const baseline = await guidance('', 'rejected');
  expect(JSON.stringify(baseline)).toMatch(/needs reauthentication/);
  expect(await guidance(mode, 'rejected')).toEqual(baseline);
});
it.each(['legacy', 'permit'])('%s keeps direct retry tool guidance', async mode => {
  for (const failure of ['timeout', 'outage'] as const) {
    const baseline = await guidance('', failure);
    expect(JSON.stringify(baseline)).toMatch(/Retry in a moment/);
    expect(await guidance(mode, failure)).toEqual(baseline);
  }
});

it.each([['', 'clientId'], ['', 'clientSecret'], ['legacy', 'clientId'], ['legacy', 'clientSecret']])(
  'a change to the applied OAuth client retries the same token (%s, %s)', async (mode, field) => {
    const bridge = new FakeBridge(directory); bridge.admission = 'legacy';
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
    vi.stubEnv('HUBSPOT_CONFIG_DIR', directory);
    vi.stubEnv('HUBSPOT_CLIENT_ID', 'wrong-client'); vi.stubEnv('HUBSPOT_CLIENT_SECRET', 'fixture');
    vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '0');
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const { getOAuthClient, refreshTokenForAccount } = await import('../src/modules/accounts/oauth.js');
    const token = { access_token: 'old-access', refresh_token: 'same-refresh', expires_at: 1,
      user: 'jane@example.com', hub_id: 1, schemaVersion: 1 };
    await getAccountManager().saveToken('jane@example.com', token);
    const provider = vi.fn(async (_init?: RequestInit) => json({ error: 'invalid_grant' }, 400));
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider(init));
    const refresh = () => refreshTokenForAccount('jane@example.com', token);
    expect(await refresh()).toMatchObject({ status: 'auth_required' });
    expect(await refresh()).toMatchObject({ status: 'auth_required' });
    expect(provider).toHaveBeenCalledTimes(1);
    // The OAuth client normally holds these fields for its lifetime. Apply changed
    // credentials to it without clearing rejection memory to exercise that invariant.
    Object.assign(getOAuthClient(), { [field]: 'corrected-fixture' });
    provider.mockImplementation(async init => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get(field === 'clientId' ? 'client_id' : 'client_secret')).toBe('corrected-fixture');
      expect(body.get('refresh_token')).toBe('same-refresh');
      return json({ access_token: 'fresh-access', refresh_token: 'same-refresh', expires_in: 3600, token_type: 'bearer' });
    });
    expect(await refresh()).toMatchObject({ status: 'ok', token: { access_token: 'fresh-access' } });
    expect(provider).toHaveBeenCalledTimes(2);
  },
);
