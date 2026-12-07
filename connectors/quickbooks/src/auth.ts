/**
 * QuickBooks Online authentication module.
 *
 * OAuth2 refresh token grant with token rotation.
 * Credentials managed via env vars or configured at runtime.
 * Supports sandbox vs production environment switching.
 *
 * Environment variables:
 * - QUICKBOOKS_CLIENT_ID: Intuit Developer app Client ID
 * - QUICKBOOKS_CLIENT_SECRET: Intuit Developer app Client Secret
 * - QUICKBOOKS_REFRESH_TOKEN: OAuth2 refresh token
 * - QUICKBOOKS_REALM_ID: QuickBooks company ID (Realm ID)
 * - QUICKBOOKS_ENVIRONMENT: "sandbox" or "production" (default: "production")
 */

import { ConnectorRenewal, coordinateRefreshGrant, renewalGrantKey } from './vendor/renewalCoordinatorClient.js';
import { z } from 'zod';

import { QuickBooksError, TOKEN_URL, USER_AGENT, REQUEST_TIMEOUT_MS } from './types.js';
import { bridgeRequest } from './bridge.js';

const renewal = process.env.MCP_RENEWAL_COORDINATOR_STATE
  ? new ConnectorRenewal(process.env.MCP_RENEWAL_COORDINATOR_STATE, '[quickbooks]') : undefined;

// ── Runtime credentials ──

let clientId: string = process.env.QUICKBOOKS_CLIENT_ID ?? '';
let clientSecret: string = process.env.QUICKBOOKS_CLIENT_SECRET ?? '';
let refreshToken: string = process.env.QUICKBOOKS_REFRESH_TOKEN ?? '';
let savedRefreshToken = refreshToken;
let realmId: string = process.env.QUICKBOOKS_REALM_ID ?? '';
let environment: string = (() => {
  const envVal = process.env.QUICKBOOKS_ENVIRONMENT ?? 'production';
  if (envVal !== 'sandbox' && envVal !== 'production') {
    throw new QuickBooksError(
      `Invalid QUICKBOOKS_ENVIRONMENT: "${envVal}". Must be "sandbox" or "production".`,
      'INVALID_CONFIG',
      'Set QUICKBOOKS_ENVIRONMENT to either "sandbox" or "production".',
    );
  }
  return envVal;
})();

// ── Token cache ──

let cachedAccessToken: string | null = null;
let rejectedAccessToken: string | undefined;
let tokenExpiresAt = 0;

// ── Getters / setters ──

export function getClientId(): string {
  return clientId;
}

export function setClientId(id: string): void {
  clientId = id;
}

export function getClientSecret(): string {
  return clientSecret;
}

export function setClientSecret(s: string): void {
  clientSecret = s;
}

export function getRefreshToken(): string {
  return refreshToken;
}

export function setRefreshToken(t: string): void {
  refreshToken = t;
  savedRefreshToken = t;
}

export function getRealmId(): string {
  return realmId;
}

export function setRealmId(id: string): void {
  realmId = id;
}

export function getEnvironment(): string {
  return environment;
}

export function setEnvironment(env: string): void {
  environment = env;
}

export function clearTokenCache(rejectedToken?: string): void {
  if (rejectedToken !== undefined && cachedAccessToken !== rejectedToken) return;
  rejectedAccessToken = rejectedToken;
  cachedAccessToken = null;
  tokenExpiresAt = 0;
}

export function isConfigured(): boolean {
  return !!(clientId && clientSecret && refreshToken && realmId);
}

// ── Environment / URL helpers ──

export function getApiHost(): string {
  return environment === 'sandbox'
    ? 'sandbox-quickbooks.api.intuit.com'
    : 'quickbooks.api.intuit.com';
}

export function getBaseUrl(): string {
  return `https://${getApiHost()}/v3/company/${realmId}`;
}

export function validateEnvironment(env: string): boolean {
  return env === 'sandbox' || env === 'production';
}

// ── Token exchange ──
//
// requestToken is the only refresh-token grant in this connector: both
// getAccessToken and configure_quickbooks go through it, and both apply its
// result with adoptTokenResponse. Intuit can rotate the refresh token on any
// grant (the old one then stops working), so a grant whose response is not
// adopted leaves a dead token behind — which is how setup used to lose it.

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
});

export type TokenResponse = z.infer<typeof tokenResponseSchema>;

export interface TokenGrantCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** Why a grant failed. `code` is a standard OAuth error code, never other vendor text. */
export type TokenGrantFailure =
  | { kind: 'retry' }
  | { kind: 'timeout' }
  | { kind: 'network'; error: unknown }
  | { kind: 'http'; status: number; code?: OAuthErrorCode }
  | { kind: 'malformed'; status: number };

export type TokenGrantResult<Failure = TokenGrantFailure> =
  | { ok: true; token: TokenResponse }
  | { ok: false; failure: Failure };

/** The OAuth 2.0 error codes (RFC 6749 §5.2); the only vendor text a failed grant may show. */
const OAUTH_ERROR_CODES = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
] as const;

export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

/**
 * The failed grant's OAuth error code, when it is one of the standard codes.
 * Nothing else from the body is used: `error_description` and diagnostic
 * fields can echo the credentials just sent, and an envelope does not redact.
 */
async function oauthErrorCode(response: Response): Promise<OAuthErrorCode | undefined> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  const error = (body as { error?: unknown } | null)?.error;
  return OAUTH_ERROR_CODES.find((code) => code === error);
}

async function persistRefreshToken(refreshToken: string, baseline: string, spentRefreshToken: string) {
  const reply = await bridgeRequest('/bundled/quickbooks/update-refresh-token', {
    refreshToken, replaces: [...new Set([baseline, spentRefreshToken])],
  });
  const superseded = !reply.success && reply.code === 'superseded';
  if (superseded) console.error('[quickbooks] Renewed sign-in was replaced by a newer sign-in; nothing was saved.');
  if (reply.success && (savedRefreshToken === baseline || savedRefreshToken === spentRefreshToken)) savedRefreshToken = refreshToken;
  return { ...reply, superseded };
}

let rejectedGrant: { key: string; result: TokenGrantResult } | undefined;
/** One refresh-token grant; callers adopt the result. */
export async function requestToken(
  creds: TokenGrantCredentials, getRejectedAccessToken?: () => string | undefined,
): Promise<TokenGrantResult> {
  const keyForGrant = (token: string) => renewalGrantKey(creds.clientId, creds.clientSecret, token);
  const replaces = savedRefreshToken;
  if (renewal) {
    return coordinateRefreshGrant(renewal,
      { catalogId: 'bundled-quickbooks', envKey: 'QUICKBOOKS_REFRESH_TOKEN' }, creds.refreshToken,
      (refreshToken, dispatched) => requestTokenDirect({ ...creds, refreshToken }, dispatched),
      (refreshToken, spentRefreshToken) => persistRefreshToken(refreshToken, replaces, spentRefreshToken),
      3600, { grantKey: keyForGrant, getRejectedAccessToken });
  }
  const grantKey = keyForGrant(creds.refreshToken ?? '');
  if (creds.refreshToken && rejectedGrant?.key === grantKey) return rejectedGrant.result;
  const result = await requestTokenDirect(creds);
  if (creds.refreshToken && !result.ok && result.failure.kind === 'http'
    && (result.failure.status === 400 || result.failure.status === 401) && result.failure.code === 'invalid_grant') {
    rejectedGrant = { key: grantKey, result };
  }
  return result;
}

export async function requestTokenDirect(creds: TokenGrantCredentials, dispatched: () => void = () => {}):
  Promise<TokenGrantResult<Exclude<TokenGrantFailure, { kind: 'retry' }>>> {
  const authHeader = 'Basic ' + Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: creds.refreshToken,
  });

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    dispatched();
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: body.toString(),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      return { ok: false, failure: { kind: 'timeout' } };
    }
    return { ok: false, failure: { kind: 'network', error } };
  }

  if (!response.ok) {
    const code = await oauthErrorCode(response);
    if (signal.aborted) return { ok: false, failure: { kind: 'timeout' } };
    return { ok: false, failure: { kind: 'http', status: response.status, code } };
  }

  // A parse error message embeds a snippet of the (Intuit-controlled) body, so
  // a non-JSON or malformed 2xx is reported by status only.
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (signal.aborted) return { ok: false, failure: { kind: 'timeout' } };
    return { ok: false, failure: { kind: 'malformed', status: response.status } };
  }
  const parsed = tokenResponseSchema.safeParse(data);
  if (!parsed.success) {
    return { ok: false, failure: { kind: 'malformed', status: response.status } };
  }
  return { ok: true, token: parsed.data };
}

/**
 * Apply a successful grant to the runtime state: cache the access token and
 * take up a rotated refresh token. Returns the refresh token now in force.
 */
export function adoptTokenResponse(token: TokenResponse): { refreshToken: string; rotated: boolean } {
  rejectedAccessToken = undefined;
  cachedAccessToken = token.access_token;
  // Expire 60 seconds early to avoid edge cases
  tokenExpiresAt = Date.now() + (token.expires_in - 60) * 1000;
  const rotated = !!token.refresh_token && token.refresh_token !== refreshToken;
  if (token.refresh_token) refreshToken = token.refresh_token;
  return { refreshToken, rotated };
}

export async function getAccessToken(): Promise<string> {
  if (!clientId || !clientSecret || !refreshToken) {
    throw new QuickBooksError(
      'QuickBooks not configured. Call configure_quickbooks first.',
      'NOT_CONFIGURED',
      'Configure QuickBooks with your Intuit Developer app credentials first.',
    );
  }

  if (cachedAccessToken && Date.now() < tokenExpiresAt) {
    return cachedAccessToken;
  }

  const replaces = savedRefreshToken;
  const grantRefreshToken = refreshToken;
  const result = await requestToken({ clientId, clientSecret, refreshToken: renewal ? savedRefreshToken || refreshToken : refreshToken }, () => rejectedAccessToken);
  if (!result.ok) {
    const { failure } = result;
    switch (failure.kind) {
      case 'retry':
        throw new QuickBooksError('Sign-in renewal is temporarily unavailable.', 'TEMPORARY_AUTH_ERROR', 'Try again in a moment.');
      case 'timeout':
        throw new QuickBooksError(
          'OAuth token request timed out',
          'TIMEOUT',
          'Try again in a moment. If requests keep timing out, check your network connection.',
        );
      case 'network':
        throw failure.error;
      case 'http':
        if (failure.status === 408 || failure.status === 429 || failure.status >= 500) {
          throw new QuickBooksError(
            `OAuth token request temporarily unavailable (${failure.status}).`,
            'TEMPORARY_AUTH_ERROR',
            'Try again in a moment.',
          );
        }
        throw new QuickBooksError(
          `OAuth token refresh failed (${failure.status})${failure.code ? `: ${failure.code}` : ''}.`,
          'AUTH_FAILED',
          'Re-configure with configure_quickbooks. Check Client ID, Secret, and Refresh Token. Tokens expire after 100 days of inactivity.',
        );
      case 'malformed':
        throw new QuickBooksError(
          `OAuth token endpoint returned a non-JSON or malformed response (${failure.status}).`,
          'AUTH_FAILED',
          'Try again; if it persists, re-configure with configure_quickbooks.',
        );
      default: {
        const unreachable: never = failure;
        throw unreachable;
      }
    }
  }

  if (refreshToken !== grantRefreshToken) return getAccessToken();
  const refused = result.token.access_token === rejectedAccessToken;
  const adopted = adoptTokenResponse(result.token);
  if (adopted.rotated && !renewal) {
    persistRefreshToken(adopted.refreshToken, replaces, grantRefreshToken)
      .then((result) => {
        // A refused save leaves the old token on disk, so a restart would fail
        // to authenticate: say so rather than drop it silently.
        if (!result.success && !result.superseded) {
          console.error('Failed to persist rotated refresh token: the host app did not save it. Re-configure QuickBooks if it stops connecting after a restart.');
        }
      })
      .catch((err) => {
        console.error('Failed to persist rotated refresh token:', err instanceof Error ? err.message : String(err));
      });
  }

  if (refused) {
    tokenExpiresAt = 0;
    rejectedAccessToken = result.token.access_token;
    throw new QuickBooksError(
      'Sign-in renewal is temporarily unavailable.', 'TEMPORARY_AUTH_ERROR', 'Try again in a moment.',
    );
  }
  return result.token.access_token;
}
