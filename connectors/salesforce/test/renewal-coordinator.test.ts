import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';

renewalContractTests(testing, async directory => {
  testing.vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  testing.vi.stubEnv('SALESFORCE_CLIENT_ID', 'client');
  testing.vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  auth.saveToken(accountId, { access_token: 'old-access', refresh_token: 'old-refresh', expires_at: 1,
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' });
  const { getConnection } = await import('../src/client.js');
  const conn = await getConnection(accountId);
  return {
    identity: { provider: 'salesforce', relativePath: `credentials/${accountId}.token.json` },
    refresh: () => conn._refreshDelegate!.refresh(0),
    saved: () => {
      const saved = auth.loadToken(accountId)!;
      return { accessToken: saved.access_token, refreshToken: saved.refresh_token };
    },
    providerUrl: 'https://login.salesforce.com/services/oauth2/token',
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
});
