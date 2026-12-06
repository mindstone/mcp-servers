import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workday-renewal-401-'));
  vi.stubEnv('WORKDAY_CLIENT_ID', 'client');
  vi.stubEnv('WORKDAY_CLIENT_SECRET', 'fixture');
  vi.stubEnv('WORKDAY_REFRESH_TOKEN', 'old-refresh');
  vi.stubEnv('WORKDAY_HOST', 'wd5-services1.workday.com');
  vi.stubEnv('WORKDAY_TENANT', 'acme');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each(['sequential', 'overlap', 'repeated-current'])('replaces a rejected access token (%s)', async mode => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const now = vi.spyOn(Date, 'now');
  now.mockReturnValue(Date.now());
  let rejectApi!: () => void;
  let rejectApiStarted!: () => void;
  const rejectedApi = new Promise<void>(resolve => { rejectApi = resolve; });
  const apiStarted = new Promise<void>(resolve => { rejectApiStarted = resolve; });
  let rejectedApiCalls = 0;
  let grants = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    if (new URL(url).hostname === 'wd5-services1.workday.com' && !new URL(url).pathname.endsWith('/token')) {
      if (new Headers(init?.headers).get('authorization') === 'Bearer fresh-access') return json({ results: [] });
      rejectedApiCalls++;
      rejectApiStarted();
      if (mode !== 'sequential') await rejectedApi;
      return json({}, 401);
    }
    grants++;
    return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' });
  });
  const { setDnsLookupForTesting } = await import('../src/auth.js');
  setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const { workdayFetch } = await import('../src/client.js');
  const call = () => workdayFetch('/workers');
  const rejected = expect(call()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  if (mode === 'sequential') {
    await rejected;
  } else {
    await apiStarted;
    now.mockReturnValue(bridge.current.expiresAt! - 59_000);
    const admission = bridge.pauseNextAdmission();
    const waiting = mode === 'overlap'
      ? expect(call()).resolves.toEqual({ results: [] })
      : expect(call()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR', resolution: 'Try again in a moment.' });
    await admission.started;
    rejectApi();
    await rejected;
    if (mode === 'repeated-current') bridge.admission = 'current';
    admission.release();
    await waiting;
  }
  if (mode !== 'repeated-current') await expect(call()).resolves.toEqual({ results: [] });
  expect(rejectedApiCalls).toBe(1);
  expect(grants).toBe(mode === 'repeated-current' ? 0 : 1);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual(mode === 'sequential' ? [undefined, bridge.current.accessToken] : [undefined, undefined, bridge.current.accessToken]);
});

it('saves and reports a rotation even when the provider repeats the rejected access token', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const spent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    if (!url.endsWith('/token')) return json({}, 401);
    const refresh = new URLSearchParams(String(init?.body)).get('refresh_token')!;
    spent.push(refresh);
    if (spent.length === 1 && refresh === bridge.current.refreshToken) {
      return json({ access_token: bridge.current.accessToken, refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' });
    }
    if (refresh === 'rotated-refresh') return json({ access_token: 'fresh-access', refresh_token: 'next-refresh', expires_in: 3600, token_type: 'Bearer' });
    return json({ error: 'invalid_grant' }, 400);
  });
  const { setDnsLookupForTesting, getAccessToken } = await import('../src/auth.js');
  setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const { workdayFetch } = await import('../src/client.js');
  await expect(workdayFetch('/workers')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  bridge.strictRenewals = true;
  await expect(getAccessToken()).rejects.toMatchObject({
    code: 'TEMPORARY_AUTH_ERROR', resolution: 'Try again in a moment.',
  });
  expect(bridge.saves).toEqual([bridge.current.refreshToken, 'rotated-refresh']);
  const reports = () => bridge.calls.filter(call => call.op === 'publishRefresh').map(call => call.publication?.outcome);
  expect(reports()).toEqual([{ kind: 'success', tokens: expect.objectContaining({ refreshToken: 'rotated-refresh', expiresAt: 0 }) }]);
  await expect(getAccessToken()).resolves.toBe('fresh-access');
  expect(spent).toEqual([bridge.current.refreshToken, 'rotated-refresh']);
});

it('uses the second acknowledged rotation as the saved baseline for the next renewal', async () => {
  const bridge = new FakeBridge(directory);
  bridge.strictRenewals = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const spent: string[] = [];
  const replaces: string[][] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) {
      if (url.endsWith('update-refresh-token')) replaces.push(JSON.parse(String(init?.body)).replaces);
      return bridge.fetch(url, init);
    }
    const refresh = new URLSearchParams(String(init?.body)).get('refresh_token')!;
    const expected = ['old-refresh', 'rotation-1', 'rotation-2'][spent.length];
    spent.push(refresh);
    if (refresh !== expected) return json({ error: 'invalid_grant' }, 400);
    const token = { access_token: `access-${spent.length}`, refresh_token: `rotation-${spent.length}`,
      expires_in: 3600, token_type: 'Bearer' };
    if (spent.length === 1) {
      // Model a request in flight that learns the provider's first bearer is unusable.
      auth.adoptTokenResponse({ ...token, refresh_token: undefined });
      auth.clearTokenCache(token.access_token);
    }
    return json(token);
  });
  await expect(auth.getAccessToken()).resolves.toBe('access-2');
  auth.clearTokenCache('access-2');
  await expect(auth.getAccessToken()).resolves.toBe('access-3');
  expect(replaces.at(-1)).toEqual(['rotation-2']);
});
