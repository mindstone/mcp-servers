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
  vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.mkdirSync(path.dirname(tokenPath));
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

it('a failed save retains the pending success and retries saving before publishing without another spend', async () => {
  provider();
  const auth = await import('../src/auth.js');
  const realFs: typeof import('node:fs') = createRequire(import.meta.url)('node:fs');
  const rename = vi.spyOn(realFs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('Fixture disk unavailable'), { code: 'EIO' }); });
  syncBuiltinESMExports();
  expect(await auth.refreshToken('acme')).toEqual({ ok: false, reason: 'transient' });
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh']);
  expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('old-refresh');
  rename.mockRestore(); syncBuiltinESMExports();
  bridge.beforePublish = () => expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('rotated-refresh');
  expect(await auth.refreshToken('acme')).toMatchObject({ ok: true, accessToken: 'fresh-access' });
  expect(spends).toBe(1);
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
  expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('success');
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
  vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', '');
  vi.stubGlobal('fetch', async () => json(body, status));
  const auth = await import('../src/auth.js');
  await auth.refreshToken('acme');
  const logged = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(logged).toContain(line);
  expect(logged).not.toContain('unsafe-code-with-secrets');
  expect(logged).not.toContain('no further provider request');
});
