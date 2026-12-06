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


async function prepare(mode: string, failure: 'rejected' | 'timeout' | 'outage') {
  vi.resetModules();
  const bridge = new FakeBridge(directory); bridge.admission = mode === 'rejected' ? 'needs_re_sign_in' : mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  fs.mkdirSync(path.join(directory, 'credentials'), { recursive: true });
  const tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'same-refresh',
    expires_at: 1, client_id: 'wrong-client', subdomain: 'acme', email: 'jane@example.com' }));
  const provider = vi.fn(async () => {
    if (failure === 'timeout') throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' });
    return json({ error: failure === 'rejected' ? 'invalid_grant' : 'server_error' }, failure === 'rejected' ? 400 : 503);
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider());
  const { refreshToken } = await import('../src/auth.js');
  const { authIssueError } = await import('../src/client.js');
  const { withErrorHandling } = await import('../src/utils.js');
  const tool = withErrorHandling(async () => {
    const result = await refreshToken('acme');
    if (!result.ok) throw authIssueError(result.reason);
    return '';
  });
  return { provider, tokenPath, refresh: () => refreshToken('acme'), tool: async () => (await tool({}, undefined)).content };
}

it.each(['', 'legacy'])('a corrected client with the same token retries after rejection (%s)', async mode => {
  const fixture = await prepare(mode, 'rejected');
  expect(await fixture.refresh()).toMatchObject({ ok: false, reason: 'reconnect' });
  expect(await fixture.refresh()).toMatchObject({ ok: false, reason: 'reconnect' });
  expect(fixture.provider).toHaveBeenCalledTimes(1);
  const token = JSON.parse(fs.readFileSync(fixture.tokenPath, 'utf8'));
  fs.writeFileSync(fixture.tokenPath, JSON.stringify({ ...token, client_id: 'right-client' }));
  fixture.provider.mockImplementation(async () => json({ access_token: 'fresh-access', expires_in: 3600 }));
  expect(await fixture.refresh()).toMatchObject({ ok: true, accessToken: 'fresh-access' });
  expect(fixture.provider).toHaveBeenCalledTimes(2);
});

async function guidance(mode: string, failure: 'rejected' | 'timeout' | 'outage') {
  const fixture = await prepare(mode, failure);
  return { first: await fixture.tool(), second: await fixture.tool() };
}

it.each(['legacy', 'permit', 'rejected'])('%s keeps direct reconnect tool guidance', async mode => {
  const baseline = await guidance('', 'rejected');
  expect(JSON.stringify(baseline)).toMatch(/Reconnect Zendesk/);
  expect(await guidance(mode, 'rejected')).toEqual(baseline);
});
it.each(['legacy', 'permit'])('%s keeps direct retry tool guidance', async mode => {
  for (const failure of ['timeout', 'outage'] as const) {
    const baseline = await guidance('', failure);
    expect(JSON.stringify(baseline)).toMatch(/Try again in a moment/);
    expect(await guidance(mode, failure)).toEqual(baseline);
  }
});
