import path from 'node:path';
import { z } from 'zod';
import { ConnectorRenewal, RenewalAttemptError, RenewalRejectedError, RenewalSaveError, renewalFailureOutcome, renewalGrantKey } from './vendor/renewalCoordinatorClient.js';
import jsforce from 'jsforce';
import {
  ConnectorError,
  SALESFORCE_API_VERSION,
  type SalesforceTokenData,
  type SalesforceAccount,
} from './types.js';
import {
  getAuthMode,
  getTokenPath,
  getActiveToken,
  loadAccounts,
  loadToken,
  saveToken,
  deleteToken,
  saveAccounts,
} from './auth.js';
import { enrichFieldError } from './field-suggestions.js';

const coordinatorStatePath = process.env.MCP_RENEWAL_COORDINATOR_STATE;
const renewal = new ConnectorRenewal(coordinatorStatePath, '[salesforce]');

const TOKEN_SAVE_FAILED = 'Failed to save refreshed token';
const HttpsUrl = z.string().url().refine(value => new URL(value).protocol === 'https:');
const RefreshMetadata = z.object({ instanceUrl: HttpsUrl.optional(), identityUrl: HttpsUrl.optional() });
const REFRESH_TOKEN_EXPIRED = 'expired access/refresh token';
const RENEWAL_TEMPORARY = 'Salesforce sign-in renewal is temporarily unavailable';

// Connection cache per account
const connections = new Map<string, jsforce.Connection>();
const unsavedTokens = new WeakMap<jsforce.Connection, () => void>();
// jsforce wraps callback errors using only their message. Keep the safe classification.
const renewalFailures = new WeakMap<jsforce.Connection, 'rejected' | 'temporary'>();
const expiredRenewals = new WeakSet<jsforce.Connection>();

function getLoginUrl(tokenData: SalesforceTokenData): string {
  if (tokenData.login_url) return tokenData.login_url;
  const isSandbox =
    tokenData.instance_url.includes('test.salesforce.com') ||
    tokenData.instance_url.includes('.sandbox.') ||
    tokenData.instance_url.includes('.scratch.');
  return isSandbox
    ? 'https://test.salesforce.com'
    : 'https://login.salesforce.com';
}

/**
 * Ensure the connector is in a mode that can make API calls.
 */
export function requireAuth(): void {
  const mode = getAuthMode();
  if (mode === 'unconfigured') {
    throw new ConnectorError(
      'No Salesforce authentication configured',
      'UNCONFIGURED',
      'Set up authentication: (1) Set SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET for OAuth, or (2) Set SALESFORCE_ACCESS_TOKEN and SALESFORCE_INSTANCE_URL for manual token mode. See README for details.',
    );
  }
}

/**
 * Get a jsforce connection for the current account.
 */
export async function getConnection(accountId?: string): Promise<jsforce.Connection> {
  requireAuth();

  const { accountId: resolvedId, token: tokenData } = accountId
    ? { accountId, token: loadToken(accountId)! }
    : getActiveToken();

  if (!tokenData) {
    throw new ConnectorError(
      `Account ${accountId} not found`,
      'ACCOUNT_NOT_FOUND',
      'Call salesforce_connect_account to connect.',
    );
  }

  const cached = connections.get(resolvedId);
  if (cached) {
    // A temporary failure may be from a sign-in replaced while the old connection was cached.
    const replacedAfterFailure = renewalFailures.get(cached) === 'temporary'
      && !unsavedTokens.has(cached) && tokenData.refresh_token !== cached.refreshToken;
    if (!replacedAfterFailure) return cached;
    connections.delete(resolvedId);
  }

  const loginUrl = getLoginUrl(tokenData);
  const clientId = process.env.SALESFORCE_CLIENT_ID;
  const clientSecret = process.env.SALESFORCE_CLIENT_SECRET;

  const connectionConfig: NonNullable<ConstructorParameters<typeof jsforce.Connection>[0]> = {
    instanceUrl: tokenData.instance_url,
    accessToken: tokenData.access_token,
    version: SALESFORCE_API_VERSION,
  };

  // The host supplies OAuth client credentials in bridge mode too, so jsforce
  // normally refreshes the sign-in. Without them (manual token mode or a host
  // that supplies none), use the access token alone and report SESSION_EXPIRED
  // when it expires. jsforce requires client information with a refresh token.
  if (clientId && clientSecret && tokenData.refresh_token) {
    connectionConfig.oauth2 = { clientId, clientSecret, loginUrl };
    connectionConfig.refreshToken = tokenData.refresh_token;
  }

  let saved = tokenData;
  if (connectionConfig.refreshToken) {
    connectionConfig.refreshFn = (connection, callback) => {
      const rejectedAccessToken = connection.accessToken ?? undefined;
      renewalFailures.delete(connection);
      renewal.refresh({ provider: 'salesforce',
        relativePath: `credentials/${path.basename(getTokenPath(resolvedId))}` },
      { accessToken: saved.access_token,
        refreshToken: saved.refresh_token, expiresAt: 0 },
      async (input, dispatched) => {
        const signal = AbortSignal.timeout(30_000);
        dispatched();
        const response = await fetch(connection.oauth2.tokenServiceUrl, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: input.refreshToken!,
            client_id: clientId!, client_secret: clientSecret! }).toString(),
        });
        if (!response.ok) {
          const body = await response.text();
          let data: unknown;
          try { data = JSON.parse(body); } catch { data = undefined; }
          const parsed = z.object({ error: z.string().optional(), error_description: z.string().optional() }).safeParse(data);
          if (signal.aborted) throw new RenewalAttemptError('uncertain');
          const code = parsed.success ? parsed.data.error : `ERROR_HTTP_${response.status}`;
          throw Object.assign(new RenewalAttemptError(renewalFailureOutcome({
            kind: 'http', status: response.status, code,
          })), { name: code, message: parsed.success ? parsed.data.error_description ?? '' : body });
        }
        const result = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
          instance_url: HttpsUrl.optional(), id: HttpsUrl.optional() })
          .passthrough().parse(await response.json());
        return { accessToken: result.access_token, refreshToken: result.refresh_token ?? input.refreshToken,
          expiresAt: Date.now() + 2 * 60 * 60 * 1000,
          instanceUrl: result.instance_url ?? connection.instanceUrl, identityUrl: result.id, oauthResponse: result };
      }, async (tokens, _input, expiryForSave) => {
        RefreshMetadata.parse(tokens);
        const baseline = saved.refresh_token;
        const checkStoredSignIn = () => {
          const latest = loadToken(resolvedId);
          if (!latest || latest.refresh_token !== baseline && latest.refresh_token !== tokens.refreshToken) {
            // The next call must build from the stored sign-in, including when
            // a previously failed save is retried after a reconnect.
            if (connections.get(resolvedId) === connection) connections.delete(resolvedId);
            unsavedTokens.delete(connection);
            throw new RenewalAttemptError('uncertain');
          }
        };
        const persist = () => {
          checkStoredSignIn();
          next.expires_at = expiryForSave() ?? defaultExpiry;
          saveToken(resolvedId, next);
          if (next.expires_at === 0) expiredRenewals.add(connection);
          saved = next;
        };
        const defaultExpiry = saved.expires_at && saved.expires_at > Date.now()
          ? saved.expires_at : Date.now() + 2 * 60 * 60 * 1000;
        const next = { ...saved, instance_url: typeof tokens.instanceUrl === 'string' ? tokens.instanceUrl : saved.instance_url, access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
          expires_at: tokens.expiresAt ?? defaultExpiry };
        checkStoredSignIn();
        if (!coordinatorStatePath) {
          connection.refreshToken = tokens.refreshToken;
          if (expiryForSave() !== 0) connection.accessToken = tokens.accessToken;
        }
        try {
          persist();
          unsavedTokens.delete(connection);
        } catch (error) {
          if (error instanceof RenewalAttemptError) throw error;
          unsavedTokens.set(connection, persist);
          console.error(`[Salesforce MCP] Failed to save refreshed token for account ${resolvedId}`);
          throw new Error(TOKEN_SAVE_FAILED);
        }
      }, undefined, {
        grantKey: token => renewalGrantKey(connection.oauth2.tokenServiceUrl, clientId!, clientSecret!, token),
        rejectedAccessToken,
      }).then(tokens => {
        let response: unknown;
        try {
          RefreshMetadata.parse(tokens);
          const identity = typeof tokens.identityUrl === 'string' ? new URL(tokens.identityUrl) : undefined;
          const parts = identity?.pathname.split('/');
          connection._establish({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
            instanceUrl: typeof tokens.instanceUrl === 'string' ? tokens.instanceUrl : connection.instanceUrl,
            userInfo: parts && parts.length >= 4 ? { id: parts[3], organizationId: parts[2], url: identity!.href } : undefined });
          // jsforce types this as the full authorization response, although refresh
          // responses can omit fields. Preserve the validated provider payload unchanged.
          response = tokens.oauthResponse ?? {
            access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
            instance_url: connection.instanceUrl, id: tokens.identityUrl,
          };
          // jsforce emits inside its callback before resolving its refresh promise.
          // Emit first, so a throwing listener becomes one error callback, never a hung refresh.
          connection.emit('refresh', tokens.accessToken, response);
          expiredRenewals.delete(connection);
        } catch {
          callback(new Error('Salesforce sign-in renewal could not be completed'));
          return;
        }
        const emit = connection.emit;
        connection.emit = function (event, ...args) {
          return event === 'refresh' ? false : emit.call(this, event, ...args);
        };
        try {
          callback(undefined, tokens.accessToken, response as Awaited<ReturnType<typeof connection.oauth2.refreshToken>>);
        } finally { connection.emit = emit; }
      }, (error: unknown) => {
        const attempt = error instanceof RenewalAttemptError ? error : error instanceof Error ? error.cause : undefined;
        const providerError = attempt instanceof RenewalAttemptError ? attempt : undefined;
        const rejected = error instanceof RenewalRejectedError
          || error instanceof RenewalAttemptError && error.outcome === 'rejected';
        const reconnect = rejected || providerError instanceof RenewalAttemptError
          && providerError.outcome === 'not_dispatched'
          && ['invalid_client', 'unauthorized_client', 'invalid_request', 'invalid_scope'].includes(providerError.name);
        renewalFailures.set(connection, reconnect ? 'rejected' : 'temporary');
        if (providerError) { callback(providerError); return; }
        if (error instanceof RenewalSaveError) { callback(new Error(TOKEN_SAVE_FAILED)); return; }
        if (rejected) { callback(new Error(REFRESH_TOKEN_EXPIRED)); return; }
        callback(new Error(RENEWAL_TEMPORARY));
      });
    };
  }
  const conn = new jsforce.Connection(connectionConfig);
  if (connectionConfig.refreshToken && tokenData.expires_at === 0) expiredRenewals.add(conn);

  connections.set(resolvedId, conn);
  return conn;
}

// The call starting a refresh gets jsforce's error with a prefix before the text;
// a call waiting on the same refresh gets the original error, unwrapped.
function isRefreshFailure(error: unknown, text: string): boolean {
  return error instanceof Error && !(error instanceof ConnectorError) && !('errorCode' in error) &&
    (error.message === text || error.message.endsWith(`: ${text}`));
}

/**
 * Recognize jsforce session errors even when the vendor message varies.
 */
export function isSessionExpiredError(error: unknown): boolean {
  return error instanceof Error && (
    ('errorCode' in error && error.errorCode === 'INVALID_SESSION_ID') ||
    error.message.includes('INVALID_SESSION_ID') ||
    error.message.includes('Session expired') ||
    isRefreshFailure(error, REFRESH_TOKEN_EXPIRED)
  );
}

/**
 * Execute an operation with a jsforce connection, handling session expiry.
 */
export async function withConnection<T>(
  accountId: string | undefined,
  operation: (conn: jsforce.Connection) => Promise<T>,
): Promise<T> {
  requireAuth();

  const { accountId: resolvedId } = accountId
    ? { accountId }
    : getActiveToken();

  let conn = await getConnection(resolvedId);
  try {
    const savePendingToken = unsavedTokens.get(conn);
    if (savePendingToken) {
      try {
        if (coordinatorStatePath) {
          // Re-enter the shared flight to retry its save and publish the same permit.
          await conn._refreshDelegate!.refresh(Infinity);
        } else {
          savePendingToken();
          unsavedTokens.delete(conn);
        }
      } catch (error) {
        if (connections.get(resolvedId) !== conn) {
          conn = await getConnection(resolvedId);
        } else if (coordinatorStatePath) {
          throw error;
        } else {
          console.error(`[Salesforce MCP] Still could not save the refreshed token for account ${resolvedId}`);
        }
      }
    }
    if (expiredRenewals.has(conn)) await conn._refreshDelegate!.refresh(Infinity);
    return await operation(conn);
  } catch (error: unknown) {
    if (isRefreshFailure(error, TOKEN_SAVE_FAILED)) {
      throw new ConnectorError(
        'Could not save the renewed Salesforce sign-in',
        'TOKEN_SAVE_FAILED',
        'The request did not run. Try it again. Check that the credentials folder is writable, or Salesforce may need reconnecting after a restart.',
      );
    }
    if (renewalFailures.get(conn) === 'rejected' || isSessionExpiredError(error)) {
      // Clear cached connection on session expiry
      connections.delete(resolvedId);
      throw new ConnectorError(
        'Session expired',
        'SESSION_EXPIRED',
        'Call salesforce_connect_account to re-connect.',
      );
    }
    if (renewalFailures.get(conn) === 'temporary' || isRefreshFailure(error, RENEWAL_TEMPORARY)) {
      throw new ConnectorError(RENEWAL_TEMPORARY, 'TEMPORARY_AUTH_ERROR', 'Try again in a moment.');
    }
    await enrichFieldError(conn, error, () => connections.delete(resolvedId));
    throw error;
  }
}

/**
 * List all connected accounts with their status.
 */
export function listConnectedAccounts(): SalesforceAccount[] {
  const config = loadAccounts();
  return config.accounts.map((a) => {
    const token = loadToken(a.id);
    return {
      ...a,
      is_sandbox:
        a.instance_url?.includes('test.salesforce.com') ||
        a.instance_url?.includes('.sandbox.') ||
        false,
    };
  });
}

/**
 * Remove a connected account.
 */
export function removeAccount(usernameOrId: string): void {
  const config = loadAccounts();
  const account = config.accounts.find(
    (a) => a.username === usernameOrId || a.id === usernameOrId,
  );
  if (!account) {
    throw new ConnectorError(
      `Account not found: ${usernameOrId}`,
      'ACCOUNT_NOT_FOUND',
      'Use salesforce_list_connected_accounts to see connected accounts.',
    );
  }

  connections.delete(account.id);
  deleteToken(account.id);
  config.accounts = config.accounts.filter((a) => a.id !== account.id);
  saveAccounts(config);
  console.error(`[Salesforce MCP] Removed account: ${account.username}`);
}
