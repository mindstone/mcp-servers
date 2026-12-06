import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { http, HttpResponse, delay } from 'msw';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FakeBridge } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
import { mswServer } from './helpers/setup.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salesforce-renewal-401-'));
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'client');
  vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('parallel resource 401s invoke refreshFn once, save, publish, and retry with the renewed token', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  bridge.current.accessToken = 'stale-access';
  bridge.current.refreshToken = 'old-refresh';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'stale-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
  let spends = 0;
  let rejectedApi = 0;
  let successfulApi = 0;
  bridge.beforePublish = () => expect(auth.loadToken(accountId)?.refresh_token).toBe('rotated-refresh');
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://login.salesforce.com/services/oauth2/token', async ({ request }) => {
      expect(new URLSearchParams(await request.text()).get('refresh_token')).toBe('permitted-refresh');
      spends++;
      await delay(20);
      return HttpResponse.json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh',
        instance_url: 'https://acme.salesforce.com',
        id: 'https://login.salesforce.com/id/org/user' });
    }),
    http.get('https://acme.salesforce.com/services/data/*/sobjects', ({ request }) => {
      if (request.headers.get('authorization') !== 'Bearer fresh-access') {
        rejectedApi++;
        return HttpResponse.json([{ message: 'Session expired', errorCode: 'INVALID_SESSION_ID' }], { status: 401 });
      }
      successfulApi++;
      return HttpResponse.json({ sobjects: [] });
    }),
  );
  const { getConnection } = await import('../src/client.js');
  const conn = await getConnection(accountId);
  const results = await Promise.all([conn.describeGlobal(), conn.describeGlobal()]);
  expect(results).toEqual([{ sobjects: [] }, { sobjects: [] }]);
  expect(rejectedApi).toBeGreaterThan(0);
  expect(successfulApi).toBe(2);
  expect(spends).toBe(1);
  expect(conn.refreshToken).toBe('rotated-refresh');
  expect(bridge.calls[0].rejectedAccessToken).toBe('stale-access');
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
});

it('retries a failed save on the next call before publishing the original permit', async () => {
  const bridge = new FakeBridge(directory);
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'stale-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com' });
  vi.spyOn(auth, 'saveToken').mockImplementationOnce(() => { throw new Error('Fixture disk unavailable'); });
  let spends = 0;
  bridge.beforePublish = () => expect(auth.loadToken(accountId)?.refresh_token).toBe('rotated-refresh');
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://login.salesforce.com/services/oauth2/token', () => {
      spends++;
      return HttpResponse.json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh' });
    }),
    http.get('https://acme.salesforce.com/services/data/*/sobjects', ({ request }) =>
      request.headers.get('authorization') === 'Bearer fresh-access'
        ? HttpResponse.json({ sobjects: [] })
        : HttpResponse.json([{ message: 'Session expired', errorCode: 'INVALID_SESSION_ID' }], { status: 401 })),
  );
  const { withConnection } = await import('../src/client.js');
  const call = () => withConnection(accountId, conn => conn.describeGlobal());
  await expect(call()).rejects.toMatchObject({ code: 'TOKEN_SAVE_FAILED' });
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh']);
  await expect(call()).resolves.toEqual({ sobjects: [] });
  expect(spends).toBe(1);
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
  expect(bridge.calls[1].publication).toMatchObject({
    opId: bridge.calls[0].grant!.opId, outcome: { kind: 'success' },
  });
});

it('two tool calls keep SESSION_EXPIRED reconnect guidance after one rejection without a coordinator', async () => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'stale-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
  auth.saveAccounts({ accounts: [{ id: accountId, username: 'jane@example.com',
    instance_url: 'https://acme.salesforce.com', is_sandbox: false, connected_at: new Date().toISOString() }] });
  let spends = 0;
  mswServer.use(
    http.post('https://login.salesforce.com/services/oauth2/token', () => {
      spends++;
      return HttpResponse.json({ error: 'invalid_grant', error_description: 'expired access/refresh token' }, { status: 400 });
    }),
    http.get('https://acme.salesforce.com/services/data/*/query', () =>
      HttpResponse.json([{ message: 'Session expired', errorCode: 'INVALID_SESSION_ID' }], { status: 401 })),
  );
  const { registerQueryTools } = await import('../src/tools/query.js');
  let query!: (args: { query: string }) => Promise<{ content: Array<{ text: string }> }>;
  registerQueryTools({ registerTool: (name: string, _schema: unknown, handler: typeof query) => {
    if (name === 'salesforce_query') query = handler;
  } } as unknown as McpServer);
  for (let call = 0; call < 2; call++) {
    const result = await query({ query: 'SELECT Id FROM Account' });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'Session expired', code: 'SESSION_EXPIRED', resolution: 'Call salesforce_connect_account to re-connect.',
    });
  }
  expect(spends).toBe(1);
});

it('saves a refused renewal and spends its rotated refresh token before the next request', async () => {
  const bridge = new FakeBridge(directory);
  bridge.strictRenewals = true;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'stale-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com' });
  const spent: string[] = [];
  const sent: Array<string | null> = [];
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://login.salesforce.com/services/oauth2/token', async ({ request }) => {
      const refresh = new URLSearchParams(await request.text()).get('refresh_token')!;
      spent.push(refresh);
      if (spent.length === 1 && refresh === 'old-refresh') {
        return HttpResponse.json({ access_token: 'stale-access', refresh_token: 'rotated-refresh' });
      }
      if (refresh === 'rotated-refresh') {
        return HttpResponse.json({ access_token: 'fresh-access', refresh_token: 'next-refresh' });
      }
      return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
    }),
    http.get('https://acme.salesforce.com/services/data/*/sobjects', ({ request }) => {
      const bearer = request.headers.get('authorization');
      sent.push(bearer);
      return bearer === 'Bearer fresh-access' ? HttpResponse.json({ sobjects: [] })
        : HttpResponse.json([{ message: 'Session expired', errorCode: 'INVALID_SESSION_ID' }], { status: 401 });
    }),
  );
  const { withConnection } = await import('../src/client.js');
  const call = () => withConnection(accountId, conn => conn.describeGlobal());
  await expect(call()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
  expect(auth.loadToken(accountId)).toMatchObject({ refresh_token: 'rotated-refresh', expires_at: 0 });
  await expect(call()).resolves.toEqual({ sobjects: [] });
  expect(sent).toEqual(['Bearer stale-access', 'Bearer fresh-access']);
  expect(spent).toEqual(['old-refresh', 'rotated-refresh']);
});
