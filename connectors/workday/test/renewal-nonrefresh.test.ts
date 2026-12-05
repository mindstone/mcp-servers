import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('client_credentials bypasses the configured coordinator', async () => {
  vi.resetModules();
  vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', '/fixture-coordinator-must-not-be-read');
  const provider = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ access_token: 'fresh-access',
    expires_in: 3600, token_type: 'Bearer' })));
  vi.stubGlobal('fetch', provider);
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  const result = await auth.requestToken({ host: 'wd5-services1.workday.com', tenant: 'acme',
    clientId: 'client', clientSecret: 'fixture' });
  expect(result).toMatchObject({ ok: true, token: { access_token: 'fresh-access' } });
  expect(provider).toHaveBeenCalledTimes(1);
  expect(new URLSearchParams(String(provider.mock.calls[0][1]?.body)).get('grant_type')).toBe('client_credentials');
});
