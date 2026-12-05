import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('Custom Connection client_credentials bypasses the configured coordinator', async () => {
  vi.resetModules();
  vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', '/fixture-coordinator-must-not-be-read');
  vi.stubEnv('XERO_CLIENT_ID', 'client');
  vi.stubEnv('XERO_CLIENT_SECRET', 'fixture');
  vi.stubEnv('XERO_REFRESH_TOKEN', '');
  vi.stubEnv('XERO_CLIENT_BEARER_TOKEN', '');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { default: axios } = await import('axios');
  const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'fresh-access', expires_in: 3600 } });
  vi.spyOn(axios, 'get').mockResolvedValue({ data: [{ tenantId: 'acme' }] });
  const { CustomConnectionsXeroClient } = await import('../src/clients/xero-client.js');
  await new CustomConnectionsXeroClient({ clientId: 'client', clientSecret: 'fixture', grantType: 'client_credentials' }).authenticate();
  expect(post).toHaveBeenCalledTimes(1);
  expect(new URLSearchParams(String(post.mock.calls[0][1])).get('grant_type')).toBe('client_credentials');
  expect(fetch).not.toHaveBeenCalled();
});
