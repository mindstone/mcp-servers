import { RenewalWaitError } from '../src/vendor/renewalCoordinatorClient.js';
import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
renewalContractTests(testing, async (_directory, bridge) => {
  const auth = await import('../src/auth/token-grant.js');
  return { identity: { catalogId: 'xero', envKey: 'XERO_REFRESH_TOKEN' }, refresh: async () => {
      const result = await auth.requestRefreshGrant({ clientId: 'client', clientSecret: 'fixture' }, 'old-refresh');
      if (!result.ok && result.failure.kind === 'timeout') throw new RenewalWaitError();
      return result;
    },
    directRefresh: () => auth.requestRefreshGrantDirect({ clientId: 'client', clientSecret: 'fixture' }, 'old-refresh'),
    saved: () => ({ refreshToken: bridge.saves.at(-1) }),
    providerUrl: auth.XERO_TOKEN_URL,
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
});
