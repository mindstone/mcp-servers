import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { http, HttpResponse, delay } from 'msw';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
import { mswServer } from './helpers/setup.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zendesk-renewal-401-'));
  vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('two concurrent OAuth resource 401s spend once and both retry', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  bridge.current.accessToken = 'stale-access';
  bridge.current.refreshToken = 'old-refresh';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  fs.mkdirSync(path.join(directory, 'credentials'));
  const tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'stale-access', refresh_token: 'old-refresh',
    expires_at: 1, subdomain: 'acme', email: 'jane@example.com', client_id: 'client' }));
  let spends = 0;
  let rejectedApi = 0;
  bridge.beforePublish = () => expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('rotated-refresh');
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://acme.zendesk.com/oauth/tokens', async ({ request }) => {
      expect(await request.json()).toMatchObject({ refresh_token: 'permitted-refresh' });
      spends++;
      await delay(20);
      return HttpResponse.json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    }),
    http.get('https://acme.zendesk.com/api/v2/tickets.json', ({ request }) => {
      if (request.headers.get('authorization') !== 'Bearer fresh-access') {
        rejectedApi++;
        return HttpResponse.json({}, { status: 401 });
      }
      return HttpResponse.json({ tickets: [] });
    }),
  );
  const { zendeskFetch } = await import('../src/client.js');
  const account = { subdomain: 'acme', email: 'jane@example.com', authType: 'oauth' as const,
    accessToken: 'stale-access', refreshToken: 'old-refresh', expiresAt: 1 };
  const results = await Promise.all([zendeskFetch({ ...account }, '/tickets.json'), zendeskFetch({ ...account }, '/tickets.json')]);
  expect(results).toEqual([{ tickets: [] }, { tickets: [] }]);
  expect(rejectedApi).toBe(2);
  expect(spends).toBe(1);
  expect(bridge.calls[0].rejectedAccessToken).toBe('stale-access');
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
});

it.skipIf(process.platform === 'win32')('tightens an existing credential folder when saving a renewal', async () => {
  const credentials = path.join(directory, 'credentials');
  const originalUmask = process.umask(0);
  try {
    fs.mkdirSync(credentials, { mode: 0o755 });
  } finally {
    process.umask(originalUmask);
  }
  const tokenPath = path.join(credentials, 'acme.token.json');
  fs.writeFileSync(tokenPath, JSON.stringify({
    access_token: 'old-access', refresh_token: 'old-refresh', expires_at: 1,
    subdomain: 'acme', email: 'jane@example.com', client_id: 'client',
  }));
  mswServer.use(http.post('https://acme.zendesk.com/oauth/tokens', () =>
    json({ access_token: 'fresh-access', expires_in: 3600 })));
  const { refreshToken } = await import('../src/auth.js');
  await expect(refreshToken('acme')).resolves.toMatchObject({ ok: true });
  expect(fs.statSync(credentials).mode & 0o777).toBe(0o700);
  expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
});

it('API-token 401s do not contact the coordinator or refresh endpoint', async () => {
  const bridge = new FakeBridge(directory);
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  mswServer.use(http.get('https://acme.zendesk.com/api/v2/tickets.json', () => HttpResponse.json({}, { status: 401 })));
  const { zendeskFetch } = await import('../src/client.js');
  await expect(zendeskFetch({ subdomain: 'acme', email: 'jane@example.com', authType: 'api-token',
    apiToken: 'fixture-only', accessToken: '', expiresAt: Number.MAX_SAFE_INTEGER }, '/tickets.json')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  expect(bridge.calls).toHaveLength(0);
});

it.each(['unset', 'permit', 'legacy'])('two calls preserve reconnect guidance and coordinated calls can heal (%s)', async mode => {
  const bridge = new FakeBridge(directory); bridge.admission = mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode === 'unset' ? '' : bridge.statePath);
  fs.mkdirSync(path.join(directory, 'credentials'));
  fs.writeFileSync(path.join(directory, 'credentials/acme.token.json'), JSON.stringify({
    access_token: 'stale-access', refresh_token: 'old-refresh', expires_at: 1,
    subdomain: 'acme', email: 'jane@example.com', client_id: 'client',
  }));
  let spends = 0;
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://acme.zendesk.com/oauth/tokens', () => {
      spends++;
      return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
    }),
    http.get('https://acme.zendesk.com/api/v2/tickets.json', ({ request }) =>
      request.headers.get('authorization') === 'Bearer current-access'
        ? HttpResponse.json({ tickets: [] }) : HttpResponse.json({}, { status: 401 })),
  );
  const { zendeskFetch } = await import('../src/client.js');
  const account = { subdomain: 'acme', email: 'jane@example.com', authType: 'oauth' as const,
    accessToken: 'stale-access', refreshToken: 'old-refresh', expiresAt: 1 };
  for (let call = 0; call < 2; call++) {
    await expect(zendeskFetch(account, '/tickets.json')).rejects.toMatchObject({
      message: 'Your Zendesk connection needs you to sign in again.', code: 'AUTH_FAILED',
      resolution: "Reconnect Zendesk by signing in again from your app's connector settings.",
    });
    if (mode === 'permit') bridge.admission = 'needs_re_sign_in';
  }
  expect(spends).toBe(1);
  if (mode !== 'unset') {
    bridge.admission = 'current';
    await expect(zendeskFetch(account, '/tickets.json')).resolves.toEqual({ tickets: [] });
    expect(bridge.calls.filter(call => call.op === 'beforeRefresh')).toHaveLength(3);
  }
});

it('a 401 during proactive renewal prevents the stale bearer from being used by either call', async () => {
  const bridge = new FakeBridge(directory);
  bridge.currentUntilRejected = true;
  bridge.current.accessToken = 'stale-access';
  bridge.current.refreshToken = 'old-refresh';
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  fs.mkdirSync(path.join(directory, 'credentials'));
  fs.writeFileSync(path.join(directory, 'credentials/acme.token.json'), JSON.stringify({
    access_token: 'stale-access', refresh_token: 'old-refresh', expires_at: 1,
    subdomain: 'acme', email: 'jane@example.com', client_id: 'client',
  }));
  const admission = bridge.pauseNextAdmission();
  let notify401!: () => void;
  const rejected = new Promise<void>(resolve => { notify401 = resolve; });
  let rejectedApi = 0;
  let spends = 0;
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) =>
      bridge.fetch(request.url, { body: await request.text() })),
    http.post('https://acme.zendesk.com/oauth/tokens', () => {
      spends++;
      return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    }),
    http.get('https://acme.zendesk.com/api/v2/tickets.json', ({ request }) => {
      if (request.headers.get('authorization') === 'Bearer fresh-access') return json({ tickets: [] });
      rejectedApi++;
      notify401();
      return json({}, 401);
    }),
  );
  const { refreshToken } = await import('../src/auth.js');
  const { zendeskFetch } = await import('../src/client.js');
  const account = { subdomain: 'acme', email: 'jane@example.com', authType: 'oauth' as const,
    accessToken: 'stale-access', refreshToken: 'old-refresh', expiresAt: 1 };
  const renewing = refreshToken('acme');
  await admission.started;
  const call = zendeskFetch(account, '/tickets.json');
  await rejected;
  // Wait until the 401 handler has joined the paused flight.
  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('401 Unauthorized')));
  admission.release();
  await expect(Promise.all([renewing, call])).resolves.toMatchObject([
    { ok: true, accessToken: 'fresh-access' }, { tickets: [] },
  ]);
  expect(rejectedApi).toBe(1);
  expect(spends).toBe(1);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual([undefined, 'stale-access']);
});
