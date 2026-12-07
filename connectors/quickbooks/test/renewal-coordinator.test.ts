import { RenewalWaitError } from '../src/vendor/renewalCoordinatorClient.js';
import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
renewalContractTests(testing, async (_directory, bridge) => {
  const auth = await import('../src/auth.js');
  return { identity: { catalogId: 'bundled-quickbooks', envKey: 'QUICKBOOKS_REFRESH_TOKEN' }, refresh: async () => {
      const result = await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'old-refresh' });
      if (!result.ok && result.failure.kind === 'retry') throw new RenewalWaitError();
      return result;
    },
    directRefresh: () => auth.requestTokenDirect({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'old-refresh' }),
    reportsTimeoutFailure: true,
    saved: () => ({ refreshToken: bridge.saves.at(-1) }),
    providerUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
});
