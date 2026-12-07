import { RenewalWaitError } from '../src/vendor/renewalCoordinatorClient.js';
import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
renewalContractTests(testing, async (_directory, bridge) => {
  const auth = await import('../src/auth.js');
  auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
  return { identity: { catalogId: 'bundled-workday', envKey: 'WORKDAY_REFRESH_TOKEN' }, refresh: async () => {
      const result = await auth.requestToken({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'old-refresh', host: 'wd5-services1.workday.com', tenant: 'acme' });
      if (!result.ok && result.failure.kind === 'retry') throw new RenewalWaitError();
      return result;
    },
    directRefresh: () => auth.requestTokenDirect({ clientId: 'client', clientSecret: 'fixture', refreshToken: 'old-refresh', host: 'wd5-services1.workday.com', tenant: 'acme' }),
    reportsTimeoutFailure: true,
    saved: () => ({ refreshToken: bridge.saves.at(-1) }),
    providerUrl: 'https://wd5-services1.workday.com/ccx/oauth2/acme/token',
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
});
