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
      : expect(call()).rejects.toMatchObject({ code: 'AUTH_FAILED', resolution: expect.stringMatching(/Re-configure/) });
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
