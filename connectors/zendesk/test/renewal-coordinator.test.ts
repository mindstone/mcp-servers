import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
import fs from 'node:fs';
import path from 'node:path';
import { RenewalWaitError } from '../src/vendor/renewalCoordinatorClient.js';

renewalContractTests(testing, async directory => {
  testing.vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  testing.vi.stubEnv('ZENDESK_CLIENT_ID', 'client');
  const tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh',
    expires_at: 1, client_id: 'client', subdomain: 'acme', email: 'jane@example.com' }));
  const auth = await import('../src/auth.js');
  return {
    identity: { provider: 'zendesk', relativePath: 'credentials/acme.token.json' },
    // The connector exposes wait as a transient result; adapt it to the shared contract.
    refresh: async () => {
      const result = await auth.refreshToken('acme');
      if (!result.ok && result.reason === 'transient') throw new RenewalWaitError();
      return result;
    },
    saved: () => {
      const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      return { accessToken: saved.access_token, refreshToken: saved.refresh_token };
    },
    providerUrl: 'https://acme.zendesk.com/oauth/tokens',
    requestRefreshToken: init => (JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token,
  };
});
