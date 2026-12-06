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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each(['sequential', 'overlap'])('replaces the bearer rejected by a real SDK API call (%s)', async mode => {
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
  let rejectApi!: () => void;
  let rejectApiStarted!: () => void;
  const rejectedApi = new Promise<void>(resolve => { rejectApi = resolve; });
  const apiStarted = new Promise<void>(resolve => { rejectApiStarted = resolve; });
  sdkAxios.defaults.adapter = async config => {
    const bearer = config.headers.get('Authorization');
    sent.push(bearer);
    const response = { data: { Organisations: [] }, status: 200, statusText: '', headers: {}, config };
    if (bearer === 'Bearer fresh-access') return response;
    rejectApiStarted();
    if (mode === 'overlap') await rejectedApi;
    const request = { getHeaders: () => ({}) };
    throw new sdkAxios.AxiosError('Fixture unauthorized', 'ERR_BAD_REQUEST', config, request, { ...response, status: 401 });
  };
  const call = async () => {
    await xeroClient.authenticate();
    return xeroClient.accountingApi.getOrganisations(xeroClient.tenantId);
  };
  const rejected = expect(call()).rejects.toBeDefined();
  if (mode === 'overlap') {
    await apiStarted;
    vi.spyOn(Date, 'now').mockReturnValue(bridge.current.expiresAt! - 4 * 60_000);
    const admission = bridge.pauseNextAdmission();
    const waiting = expect(call()).resolves.toMatchObject({ body: { organisations: [] } });
    await admission.started;
    rejectApi();
    await rejected;
    admission.release();
    await waiting;
  } else {
    await rejected;
  }
  await expect(call()).resolves.toMatchObject({ body: { organisations: [] } });
  expect(sent).toEqual(mode === 'overlap'
    ? ['Bearer current-access', 'Bearer fresh-access', 'Bearer fresh-access']
    : ['Bearer current-access', 'Bearer fresh-access']);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual(mode === 'overlap' ? [undefined, undefined, bridge.current.accessToken] : [undefined, bridge.current.accessToken]);
});

it.each([true, false])('resolves the replacement sign-in company before accounting calls (company available: %s)', async available => {
  const bridge = new FakeBridge(directory);
  bridge.admission = 'current';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const lookups: unknown[] = [];
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    expect(url).toMatch(/\/connections$/);
    const bearer = new Headers(init?.headers).get('authorization');
    lookups.push(bearer);
    return json(bearer === 'Bearer current-access' ? [{ tenantId: 'original-company' }] :
      available ? [{ tenantId: 'replacement-company' }] : []);
  });
  const { xeroClient } = await import('../src/clients/xero-client.js');
  await xeroClient.authenticate();
  expect(xeroClient.tenantId).toBe('original-company');
  sdkAxios.defaults.adapter = async config => {
    sent.push(config.headers.get('xero-tenant-id'));
    return { data: { Organisations: [] }, status: 200, statusText: '', headers: {}, config };
  };

  vi.spyOn(Date, 'now').mockReturnValue(bridge.current.expiresAt! - 4 * 60_000);
  Object.assign(bridge.current, { accessToken: 'replacement-access', refreshToken: 'replacement-refresh' });
  const installTokens = vi.spyOn(xeroClient, 'setTokenSet');
  const call = async () => {
    await xeroClient.authenticate();
    return xeroClient.accountingApi.getOrganisations(xeroClient.tenantId);
  };
  if (available) await call();
  else await expect(call()).rejects.toThrow(/Click Connect/);
  expect(lookups).toEqual(['Bearer current-access', 'Bearer replacement-access']);
  if (available) expect(installTokens).toHaveBeenCalledOnce();
  else expect(installTokens).not.toHaveBeenCalled();
  expect(sent).toEqual(available ? ['replacement-company'] : []);
});

it('renews a rejected bearer after the host answered the earlier result with wait', async () => {
  const bridge = new FakeBridge(directory);
  bridge.publication = 'wait';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  const grant = vi.fn()
    .mockImplementationOnce(() => json({ access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 3600 }))
    .mockImplementationOnce(() => json({ access_token: 'second-access', refresh_token: 'second-refresh', expires_in: 3600 }));
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    if (url.endsWith('/connections')) return json([{ tenantId: 'company' }]);
    return grant();
  });
  const { xeroClient } = await import('../src/clients/xero-client.js');
  const sent: unknown[] = [];
  sdkAxios.defaults.adapter = async config => {
    const bearer = config.headers.get('Authorization');
    sent.push(bearer);
    const response = { data: { Organisations: [] }, status: 200, statusText: '', headers: {}, config };
    if (bearer !== 'Bearer first-access') return response;
    const request = { getHeaders: () => ({}) };
    throw new sdkAxios.AxiosError('Fixture unauthorized', 'ERR_BAD_REQUEST', config, request, { ...response, status: 401 });
  };
  const call = async () => {
    await xeroClient.authenticate();
    return xeroClient.accountingApi.getOrganisations(xeroClient.tenantId);
  };
  await expect(call()).rejects.toBeDefined();
  await expect(call()).resolves.toMatchObject({ body: { organisations: [] } });
  expect(grant).toHaveBeenCalledTimes(2);
  expect(sent).toEqual(['Bearer first-access', 'Bearer second-access']);
  expect(bridge.calls.filter(call => call.op === 'publishRefresh').map(call => call.publication?.outcome.kind))
    .toEqual(['success', 'uncertain', 'success']);
});

it('keeps the first company and bearer through a multi-request tool call', async () => {
  const bridge = new FakeBridge(directory);
  bridge.admission = 'current';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    const bearer = new Headers(init?.headers).get('Authorization');
    return json([{ tenantId: bearer === 'Bearer current-access' ? 'first-company' : 'second-company' }]);
  });
  const { xeroClient } = await import('../src/clients/xero-client.js');
  const { default: updateBankTransaction } = await import('../src/tools/update/update-bank-transaction.tool.js');
  let firstRequestStarted!: () => void;
  let finishFirstRequest!: () => void;
  const started = new Promise<void>(resolve => { firstRequestStarted = resolve; });
  const pending = new Promise<void>(resolve => { finishFirstRequest = resolve; });
  const sent: unknown[][] = [];
  sdkAxios.defaults.adapter = async config => {
    sent.push([config.headers.get('xero-tenant-id'), config.headers.get('Authorization')]);
    if (sent.length === 1) {
      firstRequestStarted();
      await pending;
    }
    const data = { BankTransactions: [{ BankTransactionID: 'fixture', BankAccount: {}, Type: 'SPEND' }] };
    return { data, status: 200, statusText: '', headers: {}, config };
  };

  const call = () => updateBankTransaction().handler({ bankTransactionId: 'fixture' }, {} as never);
  const first = call();
  await started;
  vi.spyOn(Date, 'now').mockReturnValue(bridge.current.expiresAt! - 4 * 60_000);
  bridge.current.accessToken = 'second-access';
  bridge.current.refreshToken = 'second-refresh';
  bridge.current.expiresAt = Date.now() + 3600000;
  try {
    await xeroClient.authenticate();
  } finally {
    finishFirstRequest();
  }
  expect(await first).not.toHaveProperty('isError', true);
  expect(await call()).not.toHaveProperty('isError', true);
  expect(sent).toEqual([
    ['first-company', 'Bearer current-access'], ['first-company', 'Bearer current-access'],
    ['second-company', 'Bearer second-access'], ['second-company', 'Bearer second-access'],
  ]);
});
