import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
import { loadSdkAxios } from '../src/clients/sdk-axios.js';

const sdkAxios = loadSdkAxios();
const originalAdapter = sdkAxios.defaults.adapter;
let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xero-renewal-401-'));
  vi.stubEnv('XERO_CLIENT_ID', 'client');
  vi.stubEnv('XERO_CLIENT_SECRET', 'fixture');
  vi.stubEnv('XERO_REFRESH_TOKEN', 'old-refresh');
  vi.stubEnv('XERO_CLIENT_BEARER_TOKEN', '');
});
afterEach(() => {
  sdkAxios.defaults.adapter = originalAdapter;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('names the bearer rejected by a real SDK API call and uses fresh credentials on the next call', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    if (url.endsWith('/connections')) return json([{ tenantId: 'company' }]);
    return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'Bearer' });
  });
  const { xeroClient } = await import('../src/clients/xero-client.js');
  const sent: unknown[] = [];
  sdkAxios.defaults.adapter = async config => {
    const bearer = config.headers.get('Authorization');
    sent.push(bearer);
    const response = { data: { Organisations: [] }, status: 200, statusText: '', headers: {}, config };
    if (bearer === 'Bearer fresh-access') return response;
    const request = { getHeaders: () => ({}) };
    throw new sdkAxios.AxiosError('Fixture unauthorized', 'ERR_BAD_REQUEST', config, request, { ...response, status: 401 });
  };
  const call = async () => {
    await xeroClient.authenticate();
    return xeroClient.accountingApi.getOrganisations(xeroClient.tenantId);
  };
  await expect(call()).rejects.toBeDefined();
  await expect(call()).resolves.toMatchObject({ body: { organisations: [] } });
  expect(sent).toEqual(['Bearer current-access', 'Bearer fresh-access']);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual([undefined, bridge.current.accessToken]);
});
