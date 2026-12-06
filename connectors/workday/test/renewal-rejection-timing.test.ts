import * as testing from 'vitest';
import { testRejectionTiming } from '../../../packages/connector-renewal-client/test/rejection-timing.js';
import { ConnectorRenewal, coordinateRefreshGrant, RenewalAttemptError } from '../src/vendor/renewalCoordinatorClient.js';

testRejectionTiming(testing, ConnectorRenewal, coordinateRefreshGrant, RenewalAttemptError);
