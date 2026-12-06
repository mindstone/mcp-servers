import { ConnectorRenewal, RenewalAttemptError, RenewalRejectedError, RenewalWaitError, renewalGrantKey } from '../../vendor/renewalCoordinatorClient.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CredentialLockOptions } from '../../utils/credentialLock.js';
import { ensurePrivateCredentialDirectory } from '../../utils/credentialDirectory.js';
import { withHubSpotCredentialLock } from '../../utils/credentialLock.js';
import logger from '../../utils/logger.js';
import { readHubSpotResponse } from '../../api/response-parsing.js';
import { HubSpotResponses } from '../../api/response-schemas.js';
import {
  getAccountManager,
  type TokenData,
  TokenPersistFailedError,
} from './manager.js';

const renewal = process.env.MCP_RENEWAL_COORDINATOR_STATE
  ? new ConnectorRenewal(process.env.MCP_RENEWAL_COORDINATOR_STATE, '[hubspot]') : undefined;

const HUBSPOT_TOKEN_URL = 'https://api.hubapi.com/oauth/v1/token';
const HUBSPOT_TOKEN_INFO_URL = 'https://api.hubapi.com/oauth/v1/access-tokens';
const TOKEN_SCHEMA_VERSION = 1;

// Scope tiers for HubSpot OAuth
export type HubSpotScopeTier = 'readonly' | 'full';

// ⚠️ KEEP IN SYNC with src/main/services/hubspotAuthService.ts
// These scope arrays are duplicated because this MCP server is a standalone TS project
// that cannot import from src/main/. When adding or removing scopes, update BOTH files.

// Base scopes required for all tiers
const HUBSPOT_BASE_SCOPES = [
  'oauth',
  'crm.objects.owners.read',
  'crm.schemas.contacts.read',
  'crm.schemas.companies.read',
  'crm.schemas.deals.read',
];

// Read-only scopes (safe for free HubSpot accounts)
const HUBSPOT_READ_SCOPES = [
  'crm.objects.contacts.read',
  'crm.objects.companies.read',
  'crm.objects.deals.read',
  'crm.objects.products.read',
  'crm.objects.line_items.read',
  'crm.lists.read', // Lists/segments API - requires re-auth for existing users
  'conversations.read', // Conversations Inbox API: read ticket thread/message bodies (requires re-auth for existing users)
];

// Optional scopes (requested via optional_scope; some require paid HubSpot)
const HUBSPOT_WRITE_SCOPES = [
  'crm.objects.contacts.write',
  'crm.objects.companies.write',
  'crm.objects.deals.write',
  'crm.objects.products.write',
  'crm.objects.line_items.write',
  'crm.objects.leads.read',
  'crm.objects.leads.write',
  'files', // File manager: upload, manage, attach files to records
  'forms', // Read access to forms and submissions
  'tickets', // Service Hub feature
  'content', // Marketing Hub: analytics, marketing emails
  'automation', // Workflow read-only interrogation (v4 BETA) — in write array for optional_scope pattern
  'cms.knowledge_base.articles.read', // Knowledge Base article read via GraphQL (Service Hub Pro+)
  'collector.graphql_query.execute', // GraphQL API access (Content Hub Pro / Sales Hub Ent / Service Hub Ent)
];

// Full scope set (existing behavior)
const HUBSPOT_FULL_SCOPES = [
  ...HUBSPOT_BASE_SCOPES,
  ...HUBSPOT_READ_SCOPES,
  ...HUBSPOT_WRITE_SCOPES,
];

// Read-only scope set (for free accounts)
const HUBSPOT_READONLY_SCOPES = [
  ...HUBSPOT_BASE_SCOPES,
  ...HUBSPOT_READ_SCOPES,
];

/**
 * Get OAuth scopes for a given tier
 */
export function getScopesForTier(tier: HubSpotScopeTier = 'full'): string[] {
  return tier === 'readonly' ? HUBSPOT_READONLY_SCOPES : HUBSPOT_FULL_SCOPES;
}

interface HubSpotTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

interface HubSpotTokenErrorResponse {
  error?: string;
  error_description?: string;
  message?: string;
}

export class HubSpotOAuthError extends Error {
  constructor(
    message: string,
    public code: string,
    public resolution?: string
  ) {
    super(message);
    this.name = 'HubSpotOAuthError';
  }
}

export class RefreshTransientError extends Error {
  readonly code = 'REFRESH_TRANSIENT';

  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'RefreshTransientError';
  }
}

export class RefreshCooldownActiveError extends RefreshTransientError {
  readonly cooldownInduced = true;

  constructor(
    message: string,
    public readonly cooldownUntil: number,
  ) {
    super(message);
    this.name = 'RefreshCooldownActiveError';
  }
}

export class RefreshRateLimitedError extends Error {
  readonly code = 'REFRESH_RATE_LIMITED';

  constructor(
    public readonly retryAfterSeconds: number | undefined,
    public readonly cause?: unknown,
  ) {
    super('HubSpot refresh request was rate limited');
    this.name = 'RefreshRateLimitedError';
  }
}

export class RefreshMalformedResponseError extends Error {
  readonly code = 'REFRESH_MALFORMED_RESPONSE';

  constructor(public readonly cause?: unknown) {
    super('HubSpot refresh response was malformed');
    this.name = 'RefreshMalformedResponseError';
  }
}

export class RefreshNoClientCredsError extends Error {
  readonly code = 'REFRESH_NO_CLIENT_CREDS';

  constructor() {
    super('HubSpot OAuth client credentials are required to refresh tokens');
    this.name = 'RefreshNoClientCredsError';
  }
}

export type RefreshAuthRequiredReason = 'refresh_disabled' | 'invalid_grant' | 'missing_refresh_token';

export type RefreshTokenForAccountResult =
  | { status: 'ok'; token: TokenData }
  | { status: 'auth_required'; reason: RefreshAuthRequiredReason };

type RefreshHttpResult =
  | { status: 'ok'; token: TokenData }
  | { status: 'auth_required'; reason: 'invalid_grant' };

interface RefreshCircuitState {
  transientFailures: number[];
  cooldownUntil?: number;
}

interface RefreshMetrics {
  emit: (eventName: string, payload?: Record<string, unknown>) => void;
}

const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60 * 1000;

const unsavedRenewals = new Map<string, { baseline: string; token: TokenData }>();
const rejectedRefreshTokens = new Map<string, string>();
const refreshCircuitByEmail = new Map<string, RefreshCircuitState>();
const defaultRefreshMetrics: RefreshMetrics = {
  emit: () => {
    // Stage 4 telemetry stub: real metrics contract lands in Stage 5.
  },
};

let refreshMetrics: RefreshMetrics = defaultRefreshMetrics;
let nowProvider: () => number = () => Date.now();

function getRefreshState(email: string): RefreshCircuitState {
  let state = refreshCircuitByEmail.get(email);
  if (!state) {
    state = { transientFailures: [] };
    refreshCircuitByEmail.set(email, state);
  }
  return state;
}

function clearTransientFailureState(email: string): void {
  const state = getRefreshState(email);
  state.transientFailures = [];
  if (state.cooldownUntil !== undefined && nowProvider() >= state.cooldownUntil) {
    delete state.cooldownUntil;
  }
}

function enforceRefreshCooldown(email: string): void {
  const state = getRefreshState(email);
  if (state.cooldownUntil === undefined) {
    return;
  }

  const now = nowProvider();
  if (now >= state.cooldownUntil) {
    delete state.cooldownUntil;
    return;
  }

  throw new RefreshCooldownActiveError(
    `HubSpot refresh cooldown active for ${email}`,
    state.cooldownUntil,
  );
}

function recordTransientFailure(email: string): void {
  const now = nowProvider();
  const state = getRefreshState(email);
  state.transientFailures = state.transientFailures
    .filter((timestamp) => now - timestamp <= FAILURE_WINDOW_MS);
  state.transientFailures.push(now);

  if (state.transientFailures.length >= FAILURE_THRESHOLD) {
    state.cooldownUntil = now + COOLDOWN_MS;
    state.transientFailures = [];
    refreshMetrics.emit('hubspot.refresh.cooldown', {
      connector: 'hubspot',
      cooldownMs: COOLDOWN_MS,
    });
  }
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue || headerValue.trim().length === 0) {
    return undefined;
  }

  const asNumber = Number(headerValue);
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return asNumber;
  }

  const asDateMs = Date.parse(headerValue);
  if (!Number.isNaN(asDateMs)) {
    return Math.max(0, Math.ceil((asDateMs - nowProvider()) / 1000));
  }

  return undefined;
}

function shouldDisableRefresh(): boolean {
  const refreshDisabled = process.env.HUBSPOT_DISABLE_REFRESH === '1';
  const allowCloudRefresh = process.env.HUBSPOT_ALLOW_CLOUD_REFRESH === '1';
  return refreshDisabled && !allowCloudRefresh;
}

function hasOAuthClientCredentials(): boolean {
  return !!(process.env.HUBSPOT_CLIENT_ID && process.env.HUBSPOT_CLIENT_SECRET);
}

function isTokenResponse(value: unknown): value is HubSpotTokenResponse {
  if (!value || typeof value !== 'object') return false;
  const maybe = value as Partial<HubSpotTokenResponse>;
  return (
    typeof maybe.access_token === 'string' &&
    (maybe.refresh_token === undefined || typeof maybe.refresh_token === 'string') &&
    typeof maybe.expires_in === 'number' &&
    Number.isFinite(maybe.expires_in) &&
    maybe.expires_in > 0 &&
    typeof maybe.token_type === 'string'
  );
}

export class HubSpotOAuthClient {
  private clientId: string;
  private clientSecret: string;

  constructor() {
    const clientId = process.env.HUBSPOT_CLIENT_ID;
    const clientSecret = process.env.HUBSPOT_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      throw new HubSpotOAuthError(
        'Missing OAuth credentials',
        'AUTH_CONFIG_ERROR',
        'HUBSPOT_CLIENT_ID and HUBSPOT_CLIENT_SECRET must be provided'
      );
    }

    this.clientId = clientId;
    this.clientSecret = clientSecret;
  }

  async getTokenInfo(accessToken: string): Promise<{ user?: string; hub_id: number; scopes: string[] }> {
    const response = await fetch(`${HUBSPOT_TOKEN_INFO_URL}/${accessToken}`);
    
    if (!response.ok) {
      throw new HubSpotOAuthError(
        `Failed to get token info: ${response.status}`,
        'TOKEN_INFO_ERROR'
      );
    }
    
    const data = await readHubSpotResponse(response, HubSpotResponses.tokenInfo, 'GET token_info');
    return {
      user: data.user,
      hub_id: data.hub_id,
      scopes: data.scopes ?? [],
    };
  }

  async refreshToken(refreshToken: string): Promise<TokenData> {
    const result = await this.refreshTokenWithMapping(refreshToken);
    if (result.status === 'auth_required') {
      throw new HubSpotOAuthError(
        'HubSpot refresh token is no longer valid',
        'INVALID_GRANT',
        'Please re-authenticate the account',
      );
    }
    return result.token;
  }

  grantKey(refreshToken: string): string {
    return renewalGrantKey(HUBSPOT_TOKEN_URL, this.clientId, this.clientSecret, refreshToken);
  }

  async refreshTokenWithMapping(refreshToken: string, dispatched?: () => void): Promise<RefreshHttpResult> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
    });

    let response: Response;
    try {
      dispatched?.();
      response = await fetch(HUBSPOT_TOKEN_URL, {
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
    } catch (error) {
      if (error instanceof RefreshTransientError) {
        throw error;
      }
      throw new RefreshTransientError('HubSpot token refresh request failed', error);
    }

    if (response.status === 429) {
      if (dispatched) throw new RenewalAttemptError('uncertain');
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'));
      throw new RefreshRateLimitedError(retryAfterSeconds);
    }

    const responseText = await response.text();
    let parsedBody: unknown;
    if (responseText.length > 0) {
      try {
        parsedBody = JSON.parse(responseText);
      } catch (error) {
        if (response.ok) {
          throw new RefreshMalformedResponseError(error);
        }
      }
    }

    if (!response.ok) {
      const payload = (parsedBody && typeof parsedBody === 'object')
        ? parsedBody as HubSpotTokenErrorResponse
        : undefined;
      if ((dispatched ? response.status === 400 || response.status === 401
        : response.status >= 400 && response.status < 500 && response.status !== 408) && payload?.error === 'invalid_grant') {
        return { status: 'auth_required', reason: 'invalid_grant' };
      }
      if (dispatched && response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw new RenewalAttemptError('not_dispatched');
      }
      if (response.status >= 500) {
        throw new RefreshTransientError(`HubSpot token refresh failed with ${response.status}`);
      }
      throw new RefreshTransientError(`HubSpot token refresh failed with ${response.status}`);
    }

    if (!isTokenResponse(parsedBody)) {
      throw new RefreshMalformedResponseError(new Error('Missing required refresh response fields'));
    }

    logger.info('Successfully refreshed access token');

    return {
      status: 'ok',
      token: {
        access_token: parsedBody.access_token,
        refresh_token: parsedBody.refresh_token || refreshToken,
        expires_in: parsedBody.expires_in,
        expires_at: nowProvider() + parsedBody.expires_in * 1000,
        token_type: parsedBody.token_type,
        schemaVersion: TOKEN_SCHEMA_VERSION,
      },
    };
  }
}

class LegacyRefreshDisabledError extends Error {}

let oauthClientInstance: HubSpotOAuthClient | null = null;

export function getOAuthClient(): HubSpotOAuthClient {
  if (!oauthClientInstance) {
    oauthClientInstance = new HubSpotOAuthClient();
  }
  return oauthClientInstance;
}

const renewalIdentity = (tokenPath: string) => ({
  provider: 'hubspot', relativePath: `credentials/${path.basename(tokenPath)}`,
});

export function hasPendingRenewalSave(email: string): boolean {
  return renewal?.hasPendingSave(renewalIdentity(getAccountManager().getTokenPathForEmail(email))) ?? false;
}

export async function refreshTokenForAccount(
  email: string,
  currentToken: TokenData,
  opts: { lockOptions?: CredentialLockOptions; getRejectedAccessToken?: () => string | undefined } = {},
): Promise<RefreshTokenForAccountResult> {
  // Older hosts still use this flag to keep their uncoordinated copies from refreshing.
  if (!renewal && shouldDisableRefresh()) {
    return { status: 'auth_required', reason: 'refresh_disabled' };
  }

  if (!currentToken.refresh_token) {
    return { status: 'auth_required', reason: 'missing_refresh_token' };
  }

  if (!hasOAuthClientCredentials()) {
    throw new RefreshNoClientCredsError();
  }

  enforceRefreshCooldown(email);

  const accountManager = getAccountManager();
  const tokenPath = accountManager.getTokenPathForEmail(email);
  const accountsPath = accountManager.getAccountsPathForLock();
  const credentialsDir = path.dirname(tokenPath);
  const oauthClient = getOAuthClient();

  try {
    ensurePrivateCredentialDirectory(credentialsDir);

    const refreshResult = await withHubSpotCredentialLock(accountsPath, async () =>
      withHubSpotCredentialLock(tokenPath, async (assertLockHealthy) => {
        const exists = await fs.stat(tokenPath).then(() => true, error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        });
        const latest = exists ? await accountManager.getToken(email) : currentToken;
        const pending = unsavedRenewals.get(email);
        const rejectedAccessToken = opts.getRejectedAccessToken?.();
        const replacedGrant = latest.refresh_token !== currentToken.refresh_token
          && latest.refresh_token !== pending?.token.refresh_token && latest.refresh_token !== pending?.baseline;
        // HubSpot can renew the bearer without rotating the refresh token.
        const renewedRejectedToken = !pending && currentToken.access_token === rejectedAccessToken
          && latest.access_token !== currentToken.access_token;
        if (replacedGrant || renewedRejectedToken) {
          unsavedRenewals.delete(email);
          currentToken = latest;
          if (latest.access_token !== rejectedAccessToken && latest.expires_at && latest.expires_at > nowProvider()) {
            return { status: 'ok', token: latest } as const;
          }
        }
        let storedRefreshToken = latest.refresh_token;
        const saveRenewedToken = async (token: TokenData, assertUsable: () => void) => {
          const stored = await fs.stat(tokenPath).then(() => accountManager.getToken(email), error => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !exists) return undefined;
            throw error;
          });
          if (stored && stored.refresh_token !== storedRefreshToken && stored.refresh_token !== token.refresh_token) {
            throw new RenewalAttemptError('uncertain');
          }
          assertUsable();
          await accountManager.saveToken(email, token, { lockAlreadyHeld: true });
          storedRefreshToken = token.refresh_token;
        };
        if (renewal) {
          try {
            let nextToken = currentToken;
            const tokens = await renewal.refresh(
              renewalIdentity(tokenPath),
              { accessToken: currentToken.access_token, refreshToken: currentToken.refresh_token,
                expiresAt: currentToken.expires_at },
              async (input, dispatched) => {
                const result = await oauthClient.refreshTokenWithMapping(input.refreshToken!, dispatched);
                if (result.status === 'auth_required') throw new RenewalAttemptError('rejected');
                nextToken = { ...currentToken, ...result.token };
                return { accessToken: nextToken.access_token, refreshToken: nextToken.refresh_token,
                  expiresAt: nextToken.expires_at };
              }, async (tokens, _input, assertUsable) => {
                assertLockHealthy();
                nextToken = { ...nextToken, access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
                  expires_at: tokens.expiresAt ?? (currentToken.expires_at && currentToken.expires_at > nowProvider()
                    ? currentToken.expires_at : nowProvider() + (nextToken.expires_in ?? 1800) * 1000), user: currentToken.user ?? email,
                  schemaVersion: TOKEN_SCHEMA_VERSION };
                await saveRenewedToken(nextToken, assertUsable);
              }, async input => {
                if (shouldDisableRefresh()) throw new LegacyRefreshDisabledError();
                const result = await oauthClient.refreshTokenWithMapping(input.refreshToken!);
                if (result.status === 'auth_required') throw new RenewalRejectedError();
                nextToken = { ...currentToken, ...result.token };
                return { accessToken: nextToken.access_token, refreshToken: nextToken.refresh_token,
                  expiresAt: nextToken.expires_at };
              }, {
                grantKey: oauthClient.grantKey(currentToken.refresh_token!),
                getRejectedAccessToken: opts.getRejectedAccessToken,
              });
            return { status: 'ok', token: { ...nextToken, access_token: tokens.accessToken } } as const;
          } catch (error) {
            if (error instanceof LegacyRefreshDisabledError) return { status: 'auth_required', reason: 'refresh_disabled' } as const;
            if (error instanceof RenewalRejectedError) return { status: 'auth_required', reason: 'invalid_grant' } as const;
            if (error instanceof RenewalWaitError) throw new RefreshTransientError('HubSpot sign-in renewal is temporarily unavailable');
            throw error;
          }
        }
        if (rejectedRefreshTokens.get(email) === oauthClient.grantKey(currentToken.refresh_token!)) {
          return { status: 'auth_required', reason: 'invalid_grant' } as const;
        }
        const retained = unsavedRenewals.get(email);
        const tokenResult = retained && retained.token.access_token !== opts.getRejectedAccessToken?.()
          && (currentToken.refresh_token === retained.baseline
          || currentToken.refresh_token === retained.token.refresh_token)
          ? { status: 'ok' as const, token: retained.token }
          : await oauthClient.refreshTokenWithMapping(currentToken.refresh_token!);
        if (tokenResult.status === 'auth_required') {
          rejectedRefreshTokens.set(email, oauthClient.grantKey(currentToken.refresh_token!));
          return tokenResult;
        }

        assertLockHealthy();

        const nextToken: TokenData = {
          ...tokenResult.token,
          user: currentToken.user ?? email,
          hub_id: currentToken.hub_id,
          grantedScopes: currentToken.grantedScopes,
          schemaVersion: TOKEN_SCHEMA_VERSION,
        };

        unsavedRenewals.set(email, { baseline: currentToken.refresh_token!, token: nextToken });
        try {
          await saveRenewedToken(nextToken, () => {
            if (nextToken.access_token === opts.getRejectedAccessToken?.()) throw new RenewalRejectedError();
          });
        } catch (error) {
          if (error instanceof RenewalRejectedError) {
            unsavedRenewals.delete(email);
            return { status: 'auth_required', reason: 'invalid_grant' } as const;
          }
          if (error instanceof TokenPersistFailedError) {
            throw error;
          }
          throw new TokenPersistFailedError(email, tokenPath, nextToken, error);
        }

        unsavedRenewals.delete(email);
        if (nextToken.access_token === opts.getRejectedAccessToken?.()) {
          return { status: 'auth_required', reason: 'invalid_grant' } as const;
        }
        return { status: 'ok', token: nextToken } as const;
      }, opts.lockOptions),
      opts.lockOptions,
    );

    clearTransientFailureState(email);

    return refreshResult;
  } catch (error) {
    if (error instanceof RefreshTransientError) {
      if (!(error instanceof RefreshCooldownActiveError)) {
        recordTransientFailure(email);
      }
    } else {
      clearTransientFailureState(email);
    }
    throw error;
  }
}

export function __setRefreshNowProviderForTests(nowFn: (() => number) | undefined): void {
  nowProvider = nowFn ?? (() => Date.now());
}

export function __setRefreshMetricsForTests(metrics: RefreshMetrics | undefined): void {
  refreshMetrics = metrics ?? defaultRefreshMetrics;
}

export function __getRefreshStateForTests(email: string): {
  transientFailures: number[];
  cooldownUntil?: number;
} {
  const state = getRefreshState(email);
  return {
    transientFailures: [...state.transientFailures],
    cooldownUntil: state.cooldownUntil,
  };
}

export function __resetRefreshStateForTests(): void {
  refreshCircuitByEmail.clear();
  unsavedRenewals.clear();
  rejectedRefreshTokens.clear();
  refreshMetrics = defaultRefreshMetrics;
  nowProvider = () => Date.now();
  oauthClientInstance = null;
}
