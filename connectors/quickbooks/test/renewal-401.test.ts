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
    if (new URL(url).hostname === 'quickbooks.api.intuit.com' && !new URL(url).pathname.endsWith('/token')) {
      if (new Headers(init?.headers).get('authorization') === 'Bearer fresh-access') return json({ results: [] });
      rejectedApiCalls++;
      rejectApiStarted();
      if (mode !== 'sequential') await rejectedApi;
      return json({}, 401);
    }
    grants++;
    return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' });
  });
  const { qboFetch } = await import('../src/client.js');
  const call = () => qboFetch('/companyinfo/123');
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

it('uses the saved rotation when the just-renewed bearer is already rejected', async () => {
  const bridge = new FakeBridge(directory);
  bridge.strictRenewals = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const auth = await import('../src/auth.js');
  const spent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    const refresh = new URLSearchParams(String(init?.body)).get('refresh_token')!;
    spent.push(refresh);
    if (spent.length === 1 && refresh === 'old-refresh') {
      const first = { access_token: 'first-access', expires_in: 3600, token_type: 'Bearer' };
      auth.adoptTokenResponse(first);
      auth.clearTokenCache(first.access_token);
      return json({ ...first, refresh_token: 'first-refresh' });
    }
    if (refresh === 'first-refresh') return json({
      access_token: 'second-access', refresh_token: 'second-refresh', expires_in: 3600, token_type: 'Bearer',
    });
    return json({ error: 'invalid_grant' }, 400);
  });
  await expect(auth.getAccessToken()).resolves.toBe('second-access');
  expect(spent).toEqual(['old-refresh', 'first-refresh']);
  expect(bridge.saves).toEqual(['first-refresh', 'second-refresh']);
  expect(bridge.calls.filter(call => call.op === 'publishRefresh').map(call => call.publication?.outcome))
    .toMatchObject([{ kind: 'success', tokens: { expiresAt: 0 } }, { kind: 'success' }]);
});
