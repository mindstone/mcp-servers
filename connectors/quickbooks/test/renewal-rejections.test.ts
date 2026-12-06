import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('direct mode remembers a rejected token while a new sign-in can still validate', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  
  const first = await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh' });
  expect(first).toMatchObject({ ok: false, failure: { kind: 'http', code: 'invalid_grant' } });
  expect(await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh' })).toEqual(first);
  expect(provider).toHaveBeenCalledTimes(1);
  await auth.requestTokenDirect({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'rejected-refresh' });
  expect(provider).toHaveBeenCalledTimes(2);
});

it('the token request refuses redirects', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    throw new TypeError('redirect refused');
  });
  vi.stubGlobal('fetch', provider);
  const { requestTokenDirect } = await import('../src/auth.js');
  expect(await requestTokenDirect({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'refresh' }))
    .toMatchObject({ ok: false, failure: { kind: 'network' } });
  expect(provider).toHaveBeenCalledTimes(1);
});

it('two calls preserve reconfigure guidance after one rejection without a coordinator', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  auth.setClientId('client'); auth.setClientSecret('fixture'); auth.setRefreshToken('rejected-refresh'); auth.setRealmId('realm');
  for (let call = 0; call < 2; call++) {
    await expect(auth.getAccessToken()).rejects.toMatchObject({
      message: 'OAuth token refresh failed (400): invalid_grant.', code: 'AUTH_FAILED', resolution: 'Re-configure with configure_quickbooks. Check Client ID, Secret, and Refresh Token. Tokens expire after 100 days of inactivity.',
    });
  }
  expect(provider).toHaveBeenCalledTimes(1);
});
