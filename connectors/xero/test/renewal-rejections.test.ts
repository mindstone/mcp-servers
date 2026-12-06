import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('direct mode remembers a rejected token while a new sign-in can still validate', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth/token-grant.js');
  
  const first = await auth.requestRefreshGrant({ clientId: 'client', clientSecret: 'fixture' }, 'rejected-refresh');
  expect(first).toMatchObject({ ok: false, failure: { kind: 'http', code: 'invalid_grant' } });
  expect(await auth.requestRefreshGrant({ clientId: 'client', clientSecret: 'fixture' }, 'rejected-refresh')).toEqual(first);
  expect(provider).toHaveBeenCalledTimes(1);
  await auth.requestRefreshGrantDirect({ clientId: 'client', clientSecret: 'fixture' }, 'rejected-refresh');
  expect(provider).toHaveBeenCalledTimes(2);
});

it('two calls preserve Connect guidance after one rejection without a coordinator', async () => {
  vi.resetModules(); vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  vi.stubEnv('XERO_CLIENT_ID', 'client'); vi.stubEnv('XERO_CLIENT_SECRET', 'fixture');
  const provider = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
  vi.stubGlobal('fetch', provider);
  const { RefreshTokenXeroClient } = await import('../src/clients/xero-client.js');
  const client = new RefreshTokenXeroClient({ clientId: 'client', clientSecret: 'fixture' }, 'rejected-refresh');
  for (let call = 0; call < 2; call++) {
    await expect(client.authenticate()).rejects.toMatchObject({
      message: expect.stringMatching(/^Your Xero sign-in has expired or was revoked\..*click Connect to sign in again\.$/),
    });
  }
  expect(provider).toHaveBeenCalledTimes(1);
});
