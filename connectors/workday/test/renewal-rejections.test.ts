import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('direct mode remembers a rejected token while a new sign-in can still validate', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const first = await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh', host: 'wd5-services1.workday.com', tenant: 'acme' });
  expect(first).toMatchObject({ ok: false, failure: { kind: 'http', code: 'invalid_grant' } });
  expect(await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh', host: 'wd5-services1.workday.com', tenant: 'acme' })).toEqual(first);
  expect(provider).toHaveBeenCalledTimes(1);
  await auth.requestTokenDirect({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh', host: 'wd5-services1.workday.com', tenant: 'acme' });
  expect(provider).toHaveBeenCalledTimes(2);
});

it('two calls preserve reconfigure guidance after one rejection without a coordinator', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  auth.setClientId('client'); auth.setClientSecret('fixture'); auth.setRefreshToken('rejected-refresh');
  auth.setHost('wd5-services1.workday.com'); auth.setTenant('acme');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  for (let call = 0; call < 2; call++) {
    await expect(auth.getAccessToken()).rejects.toMatchObject({
      message: 'OAuth token exchange failed (400).', code: 'AUTH_FAILED', resolution: 'Re-configure with configure_workday_credentials. Check client ID, secret, and tenant.',
    });
  }
  expect(provider).toHaveBeenCalledTimes(1);
});
