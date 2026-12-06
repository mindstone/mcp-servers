import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
let tokenPath: string;
let bridge: FakeBridge;
let spends: number;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zendesk-renewal-save-'));
  bridge = new FakeBridge(directory); spends = 0;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.mkdirSync(path.dirname(tokenPath));
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({
    accounts: [{ subdomain: 'acme', email: 'jane@example.com', authType: 'oauth' }],
  }));
  fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', expires_at: 1, client_id: 'client' }));
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});
function provider(beforeResponse = () => {}) {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    spends++; beforeResponse();
    return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
  });
}

it.each(['permit', 'legacy'])('a failed save retains the pending success and retries saving before publishing without another spend (%s)', async mode => {
  bridge.admission = mode;
  provider();
  const auth = await import('../src/auth.js');
  const realFs: typeof import('node:fs') = createRequire(import.meta.url)('node:fs');
  const rename = vi.spyOn(realFs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('Fixture disk unavailable'), { code: 'EIO' }); });
  syncBuiltinESMExports();
  await expect(auth.getAccount('acme')).rejects.toMatchObject({ code: 'TOKEN_PERSIST_FAILED' });
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh']);
  expect(auth.hasUnsavedRenewal('acme')).toBe(true);
  expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('old-refresh');
  rename.mockRestore(); syncBuiltinESMExports();
  bridge.beforePublish = () => expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('rotated-refresh');
  expect(await auth.getAccount('acme')).toMatchObject({ accessToken: 'fresh-access' });
  expect(spends).toBe(1);
  expect(bridge.calls.map(call => call.op)).toEqual(mode === 'permit' ? ['beforeRefresh', 'publishRefresh'] : ['beforeRefresh']);
  if (mode === 'permit') expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('success');
});

it.each(['absent', 'changed'])('%s saves publish uncertain and never overwrite a replacement sign-in', async state => {
  provider(() => {
    if (state === 'absent') fs.unlinkSync(tokenPath);
    else fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'replacement', refresh_token: 'replacement-refresh' }));
  });
  const auth = await import('../src/auth.js');
  expect(await auth.refreshToken('acme')).toEqual({ ok: false, reason: 'transient' });
  expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('uncertain');
  if (state === 'absent') expect(fs.existsSync(tokenPath)).toBe(false);
  else expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('replacement-refresh');
  expect(spends).toBe(1);
});

it.each([
  [200, { access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 }, 'Token refreshed for the Zendesk account, expires in 3600s'],
  [400, { error: 'invalid_grant' }, 'was refused (HTTP 400, invalid_grant)'],
  [429, { error: 'rate_limited' }, 'Token refresh failed for the Zendesk account (HTTP 429, rate_limited)'],
  [503, { error: 'unsafe-code-with-secrets' }, 'Token refresh failed for the Zendesk account (HTTP 503)'],
  [200, {}, 'returned no access token'],
])('direct refresh restores branch diagnostics for HTTP %s', async (status, body, line) => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  vi.stubGlobal('fetch', async () => json(body, status));
  const auth = await import('../src/auth.js');
  await auth.refreshToken('acme');
  const logged = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(logged).toContain(line);
  expect(logged).not.toContain('unsafe-code-with-secrets');
  expect(logged).not.toContain('no further provider request');
});

it.each(['', 'permit', 'legacy'])('keeps reconnect guidance across account reloads and defers to the coordinator (%s)', async mode => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  bridge.admission = mode;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    spends++; return json({ error: 'invalid_grant' }, 400);
  });
  const auth = await import('../src/auth.js');
  for (let i = 0; i < 2; i++) {
    auth.loadAccounts();
    expect(await auth.refreshToken('acme')).toEqual({ ok: false, reason: 'reconnect' });
    if (mode === 'permit') bridge.admission = 'needs_re_sign_in';
  }
  expect(spends).toBe(1);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh')).toHaveLength(mode ? 2 : 0);
});

it.each([403, 404, 408, 429, 503])('direct HTTP %i with invalid_grant stays transient', async status => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  vi.stubGlobal('fetch', async () => json({ error: 'invalid_grant' }, status));
  const auth = await import('../src/auth.js');
  expect(await auth.refreshToken('acme')).toEqual({ ok: false, reason: 'transient' });
});

it('passes an older caller’s explicit rejection alongside the disk bearer rejection', async () => {
  bridge.currentUntilRejected = true;
  bridge.current.accessToken = 'host-access';
  provider();
  const auth = await import('../src/auth.js');
  const admission = bridge.pauseNextAdmission();
  const first = auth.refreshToken('acme', 'old-access');
  await admission.started;
  const second = auth.refreshToken('acme', 'host-access');
  admission.release();
  await expect(Promise.all([first, second])).resolves.toMatchObject([
    { ok: true, accessToken: 'fresh-access' }, { ok: true, accessToken: 'fresh-access' },
  ]);
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
    .toEqual(['old-access', 'host-access']);
});

it.each(['legacy', 'standalone'])('legacy-style rotation saves the rejected bearer and preserves the next grant (%s)', async mode => {
  bridge.admission = 'legacy';
  if (mode === 'standalone') vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const auth = await import('../src/auth.js');
  let joining: ReturnType<typeof auth.refreshToken> | undefined;
  const spent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    const token = JSON.parse(String(init?.body)).refresh_token;
    spent.push(token);
    if (spent.length === 1 && token === 'old-refresh') {
      joining = auth.refreshToken('acme', 'first-access');
      return json({ access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 3600 });
    }
    const stored = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    expect(stored.refresh_token).toBe('first-refresh');
    expect(stored.expires_at).toBeLessThan(Date.now());
    if (token !== 'first-refresh') return json({ error: 'invalid_grant' }, 400);
    return json({ access_token: 'second-access', refresh_token: 'second-refresh', expires_in: 3600 });
  });
  await expect(auth.refreshToken('acme')).resolves.toMatchObject({ ok: true, accessToken: 'second-access' });
  await expect(joining).resolves.toMatchObject({ ok: true, accessToken: 'second-access' });
  expect(spent).toEqual(['old-refresh', 'first-refresh']);
});

it.each(['legacy', 'standalone'])('remembers refusal of the refresh token actually spent by the retry (%s)', async mode => {
  bridge.admission = 'legacy';
  if (mode === 'standalone') vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const auth = await import('../src/auth.js');
  let joining: ReturnType<typeof auth.refreshToken> | undefined;
  const spent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
    spent.push(JSON.parse(String(init?.body)).refresh_token);
    if (spent.length !== 1) return json({ error: 'invalid_grant' }, 400);
    joining = auth.refreshToken('acme', 'first-access');
    return json({ access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 3600 });
  });
  await expect(auth.refreshToken('acme')).resolves.toEqual({ ok: false, reason: 'reconnect' });
  await expect(joining).resolves.toEqual({ ok: false, reason: 'reconnect' });
  await expect(auth.refreshToken('acme')).resolves.toEqual({ ok: false, reason: 'reconnect' });
  expect(spent).toEqual(['old-refresh', 'first-refresh']);
});

it('retains the second rotation if its standalone save fails after a successful first save', async () => {
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const auth = await import('../src/auth.js');
  let joining: ReturnType<typeof auth.refreshToken> | undefined;
  const realFs: typeof import('node:fs') = createRequire(import.meta.url)('node:fs');
  let rename: ReturnType<typeof vi.spyOn> | undefined;
  const spent: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    spent.push(JSON.parse(String(init?.body)).refresh_token);
    if (spent.length === 1) {
      joining = auth.refreshToken('acme', 'first-access');
      return json({ access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 3600 });
    }
    if (spent.length === 2) {
      rename = vi.spyOn(realFs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('Fixture disk unavailable'), { code: 'EIO' }); });
      syncBuiltinESMExports();
      return json({ access_token: 'second-access', refresh_token: 'second-refresh', expires_in: 3600 });
    }
    return json({ error: 'invalid_grant' }, 400);
  });
  const first = auth.refreshToken('acme');
  await expect(first).rejects.toMatchObject({ code: 'TOKEN_PERSIST_FAILED' });
  await expect(joining).rejects.toMatchObject({ code: 'TOKEN_PERSIST_FAILED' });
  rename?.mockRestore();
  syncBuiltinESMExports();
  await expect(auth.getAccount('acme')).resolves.toMatchObject({ accessToken: 'second-access', refreshToken: 'second-refresh' });
  expect(spent).toEqual(['old-refresh', 'first-refresh']);
});
