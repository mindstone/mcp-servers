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

it.each([["", "clientId"], ["", "clientSecret"], ["", "host"], ["", "tenant"], ["legacy", "clientId"], ["legacy", "clientSecret"], ["legacy", "host"], ["legacy", "tenant"]])('changed %s grant field %s retries with the same refresh token', async (mode, field) => {
  const bridge = new FakeBridge(directory); bridge.admission = 'legacy';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const provider = vi.fn(async () => json({ error: 'invalid_grant' }, 400));
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider());
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const keys = { clientId: 'wrong-client', clientSecret: 'fixture', host: 'wd5-services1.workday.com', tenant: 'acme', refreshToken: 'same-refresh' };
  expect(await auth.requestToken(keys)).toMatchObject({ ok: false });
  expect(await auth.requestToken(keys)).toMatchObject({ ok: false });
  expect(provider).toHaveBeenCalledTimes(1);
  const corrected = { clientId: 'right-client', clientSecret: 'corrected-fixture', host: 'wd2-services1.workday.com', tenant: 'other' };
  Object.assign(keys, { [field]: corrected[field as keyof typeof corrected] });
  provider.mockImplementation(async () => json({ access_token: 'fresh-access', expires_in: 3600, token_type: 'Bearer' }));
  expect(await auth.requestToken(keys)).toMatchObject({ ok: true, token: { access_token: 'fresh-access' } });
  expect(provider).toHaveBeenCalledTimes(2);
});

async function guidance(mode: string, failure: 'rejected' | 'rejected401' | 'timeout' | 'outage' | 'rate_limit', concurrent = false) {
  vi.resetModules();
  const bridge = new FakeBridge(directory); bridge.admission = mode === 'rejected' ? 'needs_re_sign_in' : mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const provider = vi.fn(async () => {
    if (failure === 'timeout') throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' });
    return json({ error: 'invalid_grant' }, failure === 'rejected401' ? 401 : failure === 'rejected' ? 400 : failure === 'rate_limit' ? 429 : 503);
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider());
  const auth = await import('../src/auth.js');
  const { withErrorHandling } = await import('../src/utils.js');
  auth.setClientId('client'); auth.setClientSecret('fixture'); auth.setRefreshToken('same-refresh');
  auth.setHost('wd5-services1.workday.com'); auth.setTenant('acme');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const handler = withErrorHandling(async () => { await auth.getAccessToken(); return ''; });
  const tool = async () => (await handler({}, undefined)).content;
  const [first, second] = concurrent ? await Promise.all([tool(), tool()]) : [await tool(), await tool()];
  if (failure.startsWith('rejected')) expect(provider).toHaveBeenCalledTimes(mode === 'rejected' ? 0 : 1);
  return { first, second };
}

it.each(['legacy', 'permit', 'rejected'])('%s rejection keeps the direct tool reconnect guidance on repeated calls', async mode => {
  const baseline = await guidance('', 'rejected');
  expect(JSON.stringify(baseline)).toMatch(/configure|Connect/);
  expect(await guidance(mode, 'rejected')).toEqual(baseline);
});

it.each(['legacy', 'permit'])('%s preserves timeout and transient tool guidance', async mode => {
  for (const failure of ['timeout', 'outage', 'rate_limit'] as const) {
    const baseline = await guidance('', failure);
    if (failure !== 'timeout') {
      expect(JSON.stringify(baseline)).toMatch(/try again/i);
      expect(JSON.stringify(baseline)).not.toMatch(/re-configure/i);
    }
    expect(await guidance(mode, failure)).toEqual(baseline);
  }
});

it('an unavailable coordinator asks the person to try again', async () => {
  const reply = JSON.stringify(await guidance('wait', 'timeout'));
  expect(reply).toMatch(/temporarily unavailable/i);
  expect(reply).toMatch(/try again/i);
});

it('asks the person to try again when a successful token reply times out while being read', async () => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const { getAccessToken, setDnsLookupForTesting, setHost, setTenant, setClientId, setClientSecret, setRefreshToken } =
    await import('../src/auth.js');
  setHost('wd5-services1.workday.com'); setTenant('acme');
  setClientId('client'); setClientSecret('fixture'); setRefreshToken('same-refresh');
  setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(15));
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const response = json({});
    const signal = init!.signal!;
    response.json = () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return response;
  });
  await expect(getAccessToken()).rejects.toMatchObject({ code: 'TIMEOUT', resolution: 'Try again in a moment.' });
});

it.each(['legacy', 'permit'])('%s keeps the classified HTTP 401 failure on repeated calls', async mode => {
  const baseline = await guidance('', 'rejected401');
  expect(JSON.stringify(baseline)).toMatch(/re-configure/i);
  expect(await guidance(mode, 'rejected401')).toEqual(baseline);
});
it.each(['legacy', 'permit'])('%s keeps transient guidance for both concurrent callers', async mode => {
  expect(await guidance(mode, 'outage', true)).toEqual(await guidance('', 'outage', true));
});
