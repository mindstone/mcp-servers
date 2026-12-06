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


const CLIENT_ERRORS = ['invalid_client', 'unauthorized_client', 'invalid_request', 'invalid_scope'] as const;
type Failure = 'rejected' | 'timeout' | 'outage' | typeof CLIENT_ERRORS[number];

async function prepare(mode: string, failure: Failure) {
  vi.resetModules();
  const bridge = new FakeBridge(directory); bridge.admission = mode === 'rejected' ? 'needs_re_sign_in' : mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'wrong-client'); vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
  const provider = vi.fn(async () => {
    if (failure === 'timeout') throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' });
    return json({ error: failure === 'rejected' ? 'invalid_grant' : failure === 'outage' ? 'server_error' : failure,
      error_description: failure === 'outage' ? 'temporarily unavailable' : 'sign-in needs reconnecting' }, failure === 'outage' ? 503 : 400);
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('http://127.0.0.1:') ? bridge.fetch(url, init) : provider());
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'old-access', refresh_token: 'same-refresh',
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
  const { withConnection } = await import('../src/client.js');
  const { withErrorHandling } = await import('../src/utils.js');
  const tool = withErrorHandling(async () => withConnection(accountId, async conn => {
    await conn._refreshDelegate!.refresh(Date.now()); return '';
  }));
  return { provider, tool: async () => (await tool({}, undefined)).content };
}

it.each(['', 'legacy'])('a corrected client with the same token retries after rejection (%s)', async mode => {
  const fixture = await prepare(mode, 'rejected');
  await fixture.tool(); await fixture.tool();
  expect(fixture.provider).toHaveBeenCalledTimes(1);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'right-client');
  fixture.provider.mockImplementation(async () => json({ access_token: 'fresh-access' }));
  expect(await fixture.tool()).toEqual([{ type: 'text', text: '' }]);
  expect(fixture.provider).toHaveBeenCalledTimes(2);
});

async function guidance(mode: string, failure: Failure) {
  const fixture = await prepare(mode, failure);
  return { first: await fixture.tool(), second: await fixture.tool() };
}

it.each(['legacy', 'permit', 'rejected'])('%s keeps direct reconnect tool guidance', async mode => {
  const baseline = await guidance('', 'rejected');
  expect(JSON.stringify(baseline)).toMatch(/salesforce_connect_account/);
  expect(await guidance(mode, 'rejected')).toEqual(baseline);
});
it.each(['legacy', 'permit'].flatMap(mode => CLIENT_ERRORS.map(failure => ({ mode, failure }))))(
  '$mode keeps reconnect tool guidance for $failure on repeated calls', async ({ mode, failure }) => {
    const baseline = await guidance('', 'rejected');
    expect(JSON.stringify(baseline)).toMatch(/salesforce_connect_account/);
    expect(await guidance(mode, failure)).toEqual(baseline);
  },
);
it.each(['legacy', 'permit'])('%s keeps retry tool guidance for timeout and transient failures', async mode => {
  for (const failure of ['timeout', 'outage'] as const) {
    const baseline = await guidance('', failure);
    expect(JSON.stringify(baseline)).toMatch(/Try.*again/);
    expect(await guidance(mode, failure)).toEqual(baseline);
  }
});
