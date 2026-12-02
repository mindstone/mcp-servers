/**
 * Slack Token Provider — manages OAuth token lifecycle for the Slack MCP server.
 *
 * Honours the byte-compatible token-file schema at
 * `${configPath}/workspaces/{teamId}.json` written by the desktop host.
 * Reads the file on every access, retaining unsaved rotations; refreshes
 * via `oauth.v2.access` when expired; rewrites with mode 0o600.
 *
 * `SLACK_DISABLE_REFRESH=1`:
 *   When set, the provider will NOT call `oauth.v2.access` on expiry.
 *   Instead, it throws a `ConnectorError` with code
 *   `TOKEN_EXPIRED_REFRESH_DISABLED`. Tool handlers catch this and emit the
 *   structured `auth_required` response so the host can dispatch reauth.
 *   Used on cloud surfaces where the desktop is sole refresh authority,
 *   preventing cross-process refresh races (single-use refresh tokens).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createConnectorRenewalClient, type RenewalPermit, type RenewalOutcome } from './connectorRenewalClient.js';
import {
  ConnectorError,
  REFRESH_AUTH_REJECTED,
  REFRESH_MALFORMED_RESPONSE,
  REFRESH_NO_CLIENT_CREDENTIALS,
  REFRESH_RATE_LIMITED,
  REFRESH_TRANSIENT,
  REQUEST_TIMEOUT_MS,
  SLACK_REFRESH_AUTH_REJECTED_ERRORS,
  type SlackTokenData,
  TOKEN_EXPIRED_REFRESH_DISABLED,
} from './types.js';
import { sanitizeErrorMessage } from './utils.js';
import { readRegularFileNoFollow, UnsafeTokenFileError } from './safeTokenFileRead.js';

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
type TokenSlot = 'bot' | 'user';
type RefreshedTokens = { accessToken: string; refreshToken: string; expiresAt?: number };
type RefreshResult = { kind: 'rotation'; tokens: RefreshedTokens } | { kind: 'usable'; accessToken: string };
type RenewalOperation = {
  opId: string;
  revision: number;
  publication?: { permit: RenewalPermit; outcome: RenewalOutcome };
};

/** User refresh failures after which a read may use the bot token instead. */
const USER_REFRESH_BOT_READ_CODES: ReadonlyArray<string> = [
  REFRESH_TRANSIENT, REFRESH_RATE_LIMITED, REFRESH_MALFORMED_RESPONSE, REFRESH_NO_CLIENT_CREDENTIALS,
];

/** Host labels and JSON formatting do not change connection authority. */
function connectionCredentials(tokens: SlackTokenData) {
  const {
    botToken, userToken, botRefreshToken, userRefreshToken,
    botExpiresAt, userExpiresAt, botUserId, authedUserId,
    appKind, appId, clientId, clientSecret,
  } = tokens;
  return {
    botToken, userToken, botRefreshToken, userRefreshToken,
    botExpiresAt, userExpiresAt, botUserId, authedUserId,
    appKind, appId, clientId, clientSecret,
  };
}

function slotCredentials(tokens: SlackTokenData, slot: TokenSlot) {
  return {
    [`${slot}Token`]: tokens[`${slot}Token`],
    [`${slot}RefreshToken`]: tokens[`${slot}RefreshToken`],
    [`${slot}ExpiresAt`]: tokens[`${slot}ExpiresAt`],
    ...(slot === 'bot' ? { botUserId: tokens.botUserId } : { authedUserId: tokens.authedUserId }),
    clientId: tokens.clientId, clientSecret: tokens.clientSecret, appKind: tokens.appKind, appId: tokens.appId,
  };
}

/**
 * Returns true when refresh is disabled by env. Unsafe equality is fine —
 * `'0'`, `'false'`, and `''` all leave refresh enabled. Anything else
 * truthy disables it.
 */
function isRefreshDisabled(): boolean {
  const v = process.env.SLACK_DISABLE_REFRESH;
  if (!v) return false;
  return v !== '0' && v.toLowerCase() !== 'false';
}

/**
 * Slack workspace IDs match `T[A-Z0-9]+` (uppercase alphanumeric, leading T).
 * Validating at construction time prevents path traversal attacks via
 * `SLACK_TEAM_ID=../../etc/passwd` and similar misconfigurations.
 */
const SLACK_TEAM_ID_PATTERN = /^T[A-Z0-9]+$/;

type RefreshEvent = 'refresh_attempt' | 'refresh_success' | 'refresh_failure';
type RefreshOutcomeCode =
  | 'success'
  | typeof REFRESH_TRANSIENT
  | typeof REFRESH_RATE_LIMITED
  | typeof REFRESH_AUTH_REJECTED
  | typeof REFRESH_MALFORMED_RESPONSE;

/**
 * Single-source structured logging for refresh outcomes. Fields: ISO
 * timestamp, team_id, event, outcome_code, slack_error_code, retry_after,
 * sanitized_message. Emitted to stderr as a single-line JSON object so an
 * operator can grep / pipe-to-jq.
 */
function logRefreshEvent(
  event: RefreshEvent,
  fields: {
    teamId: string;
    tokenType?: 'bot' | 'user';
    outcomeCode?: RefreshOutcomeCode;
    slackErrorCode?: string;
    retryAfterSeconds?: number;
    message?: string;
  },
): void {
  const payload: Record<string, unknown> = {
    ts: new Date().toISOString(),
    component: 'slack-mcp.tokenProvider',
    event,
    team_id: fields.teamId,
  };
  if (fields.tokenType) payload.token_type = fields.tokenType;
  if (fields.outcomeCode) payload.outcome_code = fields.outcomeCode;
  if (fields.slackErrorCode) {
    // Sanitize defensively — Slack error strings should be short identifiers
    // (`invalid_grant`, `token_revoked`), but a misbehaving upstream or a
    // proxied error could surface a token-shaped value here.
    payload.slack_error_code = sanitizeErrorMessage(fields.slackErrorCode);
  }
  if (typeof fields.retryAfterSeconds === 'number') {
    payload.retry_after_seconds = fields.retryAfterSeconds;
  }
  if (fields.message) payload.sanitized_message = sanitizeErrorMessage(fields.message);
  console.error(`[slack-mcp] ${JSON.stringify(payload)}`);
}

/**
 * Test-only re-export of the structured refresh logger so tests can verify
 * sanitization behaviour without driving a full refresh path. Not part of
 * the public API.
 */
export const __testOnlyLogRefreshEvent = logRefreshEvent;

export class SlackTokenProvider {
  private cachedTokens: SlackTokenData | null = null;
  private lastDiskSignature: string | null = null;
  private connectionRevision = 0;
  private readonly slotRevisions = { bot: 0, user: 0 };
  private readonly diskSlotSignatures: Record<TokenSlot, string | null> = { bot: null, user: null };
  private persistPending = false;
  private botRefreshPromise: Promise<string> | null = null;
  private userRefreshPromise: Promise<string | null> | null = null;
  private readonly renewalClient = process.env.SLACK_RENEWAL_COORDINATOR_STATE
    ? createConnectorRenewalClient(process.env.SLACK_RENEWAL_COORDINATOR_STATE) : undefined;
  private readonly renewalOperations = new Map<TokenSlot, RenewalOperation>();
  private readonly publicationFlights = new Map<TokenSlot, Promise<void>>();

  constructor(
    private readonly configPath: string,
    private readonly teamId: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {
    if (!SLACK_TEAM_ID_PATTERN.test(teamId)) {
      throw new ConnectorError(
        `Invalid SLACK_TEAM_ID: ${JSON.stringify(teamId)}. Slack workspace IDs match the pattern T[A-Z0-9]+.`,
        'INVALID_TEAM_ID',
        'Set SLACK_TEAM_ID to a valid Slack workspace ID (e.g., T0123ABCD). Reconnect Slack if you do not have one yet.',
      );
    }
  }

  private getTokenPath(): string {
    const tokenPath = path.join(this.configPath, 'workspaces', `${this.teamId}.json`);
    // Belt-and-braces: even with the regex check, verify the resolved path
    // still lives inside the configured `workspaces/` directory before any
    // disk I/O. Defends against future refactors that loosen the regex or
    // change `path.join` semantics on a future Node version.
    const resolvedRoot = path.resolve(this.configPath, 'workspaces') + path.sep;
    const resolvedToken = path.resolve(tokenPath);
    if (!resolvedToken.startsWith(resolvedRoot)) {
      throw new ConnectorError(
        `Token path escaped workspaces directory: ${resolvedToken}`,
        'INVALID_TEAM_ID',
        'Set SLACK_TEAM_ID to a valid Slack workspace ID (e.g., T0123ABCD).',
      );
    }
    return tokenPath;
  }

  /**
   * Observe disk ownership without replacing a newer unsaved rotation with
   * the unchanged credential baseline. Different credentials and confirmed
   * deletion win; credential-neutral host fields are always taken from disk.
   *
   * Distinct error codes per § 5.3 — silent failure here is a bug because
   * a corrupt file (or a `chmod 000` file) gets the same response as a
   * fresh install, which produces wrong remediation guidance.
   *
   * - ENOENT  → return null  (legitimate first-run / not-yet-authed)
   * - EACCES / EPERM → throw `TOKEN_FILE_PERMISSION_DENIED`
   * - symlink or non-regular file → throw `TOKEN_FILE_UNREADABLE` (refused)
   * - SyntaxError on parse → throw `TOKEN_FILE_CORRUPT`
   * - other unexpected → throw `TOKEN_FILE_UNREADABLE`
   */
  async loadTokens(): Promise<SlackTokenData | null> {
    const tokenPath = this.getTokenPath();
    let raw: string;
    try {
      raw = readRegularFileNoFollow(tokenPath);
    } catch (err) {
      if (err instanceof UnsafeTokenFileError) {
        throw new ConnectorError(
          'Slack token file is a symbolic link or not a regular file; refusing to read it.',
          'TOKEN_FILE_UNREADABLE',
          'Remove the symbolic link or special file at this path itself (not whatever it points to), then reconnect Slack via your MCP host application to write a fresh token file.',
          { path: tokenPath },
          'authenticate_slack_workspace',
        );
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        if (this.lastDiskSignature !== null) {
          this.connectionRevision++;
          this.slotRevisions.bot++;
          this.slotRevisions.user++;
        }
        this.diskSlotSignatures.bot = this.diskSlotSignatures.user = null;
        this.lastDiskSignature = null;
        this.cachedTokens = null;
        this.persistPending = false;
        return null;
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw new ConnectorError(
          'Slack token file exists but is not readable by this process.',
          'TOKEN_FILE_PERMISSION_DENIED',
          'Verify the host has read permission on the Slack token file. On POSIX, the file should be mode 0600 owned by the host process user.',
          { path: tokenPath },
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new ConnectorError(
        `Failed to read Slack token file: ${sanitizeErrorMessage(msg)}`,
        'TOKEN_FILE_UNREADABLE',
        'Inspect the token file path; if disk-level errors persist, reconnect via your MCP host application.',
        { path: tokenPath },
      );
    }
    try {
      const tokens = JSON.parse(raw) as SlackTokenData;
      const signature = JSON.stringify(connectionCredentials(tokens));
      if (signature !== this.lastDiskSignature) {
        let merged = tokens;
        for (const slot of ['bot', 'user'] as const) {
          const slotSignature = JSON.stringify(slotCredentials(tokens, slot));
          if (slotSignature !== this.diskSlotSignatures[slot]) this.slotRevisions[slot]++;
          else if (this.renewalClient && this.persistPending && this.cachedTokens) {
            // A sibling write must not erase this slot's unsaved rotation.
            merged = { ...merged, ...slotCredentials(this.cachedTokens, slot) };
          }
          this.diskSlotSignatures[slot] = slotSignature;
        }
        this.connectionRevision++;
        this.lastDiskSignature = signature;
        this.cachedTokens = merged;
        this.persistPending = JSON.stringify(connectionCredentials(merged)) !== signature;
      } else if (this.cachedTokens) {
        this.cachedTokens = { ...tokens, ...connectionCredentials(this.cachedTokens) };
      }
      return this.cachedTokens;
    } catch {
      // The parser's message quotes the file's contents, so it never goes out.
      throw new ConnectorError(
        'Slack token file is not valid JSON.',
        'TOKEN_FILE_CORRUPT',
        'The token file is corrupt or partially written. Re-authenticate the Slack workspace via your MCP host application to rewrite it.',
        { path: tokenPath },
      );
    }
  }

  private isExpired(expiresAt: number | undefined): boolean {
    if (!expiresAt) return false;
    return expiresAt < Date.now() + REFRESH_BUFFER_MS;
  }

  private refreshRevision(slot: TokenSlot): number {
    return this.renewalClient ? this.slotRevisions[slot] : this.connectionRevision;
  }

  /** Compatibility no-op: every access already observes disk changes. */
  invalidateCache(): void {
    // Every access observes disk; keep any newer unsaved tokens until then.
  }

  async hasTokens(): Promise<boolean> {
    const tokens = await this.loadTokens();
    return !!tokens?.botToken;
  }

  async getAuthedUserId(): Promise<string | undefined> {
    const tokens = await this.loadTokens();
    return tokens?.authedUserId;
  }

  async getBotIdentity(): Promise<{ botUserId?: string; botUsername?: string }> {
    const tokens = await this.loadTokens();
    return { botUserId: tokens?.botUserId, botUsername: tokens?.botUsername };
  }

  async getAppIdentity(): Promise<{ appKind: 'own' | 'shared'; appName?: string; botUsername?: string }> {
    const tokens = await this.loadTokens();
    return { appKind: tokens?.appKind ?? 'shared', appName: tokens?.appName, botUsername: tokens?.botUsername };
  }

  // Getters must read the current cache after awaiting this helper, with no await before revision/flight decisions.
  private async tokensForRequest(slot: TokenSlot): Promise<{ readError?: ConnectorError; useCurrentToken?: boolean }> {
    try {
      await this.loadTokens();
    } catch (readError) {
      if (readError instanceof ConnectorError && this.cachedTokens &&
          (readError.code === 'TOKEN_FILE_PERMISSION_DENIED' || readError.code === 'TOKEN_FILE_UNREADABLE')) {
        console.error(`[slack-mcp] ${readError.code}`);
        return { readError };
      }
      throw readError;
    }
    if (this.cachedTokens && this.persistPending) {
      try {
        await this.saveTokens(this.cachedTokens);
      } catch (err) {
        // The writer reports each failed retry. Healthy in-memory credentials
        // remain usable even if the disk never recovers.
        if (!(err instanceof ConnectorError && err.code === 'TOKEN_PERSIST_FAILED')) throw err;
      }
    }
    const usable = this.cachedTokens && this.usableSlotTokens(slot, this.cachedTokens);
    if (this.renewalOperations.get(slot)?.publication && usable) {
      this.publishRenewal(slot).catch(() => {
        console.error(`[slack-mcp] ${slot} renewal publication retry failed.`);
      });
      return { useCurrentToken: true };
    }
    await this.publishRenewal(slot);
    return {};
  }

  async getBotToken(): Promise<string> {
    const { readError, useCurrentToken } = await this.tokensForRequest('bot');
    const tokens = this.cachedTokens;
    if (!tokens?.botToken) {
      if (readError) throw readError;
      throw new ConnectorError(
        'No Slack bot token found.',
        'NO_TOKEN',
        'Re-authenticate the Slack workspace via your MCP host application to provision tokens.',
      );
    }

    if (useCurrentToken && this.usableSlotTokens('bot', tokens)) return tokens.botToken;

    // Non-rotating token: never expires.
    if (!tokens.botRefreshToken) return tokens.botToken;

    // Token still valid.
    if (!this.isExpired(tokens.botExpiresAt)) return tokens.botToken;

    if (readError) throw readError;

    // Refresh disabled — throw a structured error the host turns into auth_required.
    if (isRefreshDisabled()) {
      throw new ConnectorError(
        'Slack bot token expired and refresh is disabled on this surface.',
        TOKEN_EXPIRED_REFRESH_DISABLED,
        'Re-authenticate the Slack workspace via your MCP host application. The OS is the sole refresh authority for this MCP.',
      );
    }

    const refreshToken = tokens.botRefreshToken;

    if (this.botRefreshPromise) return this.botRefreshPromise;

    const revision = this.refreshRevision('bot');
    logRefreshEvent('refresh_attempt', { teamId: this.teamId, tokenType: 'bot' });
    this.botRefreshPromise = (async () => {
      try {
        const refresh = await this.coordinatedRefresh(refreshToken, 'bot', tokens, revision);
        if (refresh.kind === 'usable') return refresh.accessToken;
        const result = refresh.tokens;
        // Keep consumed refresh credentials before the ownership read can fail.
        // An already observed disconnect/replacement must not regain old tokens.
        if (revision === this.refreshRevision('bot') && this.cachedTokens) {
          // Merge into the current snapshot so the other role's completed
          // rotation and arbitrary host fields survive this save.
          this.cachedTokens = {
            ...this.cachedTokens,
            botToken: result.accessToken,
            botRefreshToken: result.refreshToken,
            botExpiresAt: result.expiresAt,
          };
          this.persistPending = true;
        }
        await this.loadTokens();
        if (revision !== this.refreshRevision('bot')) {
          await this.publishRenewal('bot');
          // Release the old flight before resolving the replacement connection.
          this.botRefreshPromise = null;
          return this.getBotToken();
        }
        const updated = this.cachedTokens!;
        await this.saveTokens(updated);
        await this.publishRenewal('bot');
        logRefreshEvent('refresh_success', {
          teamId: this.teamId,
          tokenType: 'bot',
          outcomeCode: 'success',
        });
        return updated.botToken;
      } catch (err) {
        // Persistence failure: rotated tokens survive in cachedTokens (set
        // by saveTokens BEFORE the write attempt). Re-throw distinctly so
        // the caller sees the persistence failure and can retry saving later.
        if (err instanceof ConnectorError && err.code === 'TOKEN_PERSIST_FAILED') {
          logRefreshEvent('refresh_failure', {
            teamId: this.teamId,
            tokenType: 'bot',
            outcomeCode: 'success',
            message: 'rotated tokens cached in memory only (persist failed)',
          });
          throw err;
        }

        // Refresh classification: transient / rate-limited / auth-rejected
        // / malformed. Already-classified ConnectorErrors propagate.
        if (err instanceof ConnectorError) {
          logRefreshEvent('refresh_failure', {
            teamId: this.teamId,
            tokenType: 'bot',
            outcomeCode: err.code as RefreshOutcomeCode,
            slackErrorCode: typeof err.extra?.slack_error_code === 'string' ? err.extra.slack_error_code : undefined,
            retryAfterSeconds: typeof err.extra?.retry_after_seconds === 'number' ? err.extra.retry_after_seconds : undefined,
            message: err.message,
          });
          throw err;
        }

        // Unexpected non-ConnectorError — wrap as transient (caller can
        // retry); never silently downgrade to a stale on-disk token.
        const msg = err instanceof Error ? err.message : String(err);
        logRefreshEvent('refresh_failure', {
          teamId: this.teamId,
          tokenType: 'bot',
          outcomeCode: REFRESH_TRANSIENT,
          message: msg,
        });
        throw new ConnectorError(
          'Slack bot token refresh failed unexpectedly.',
          REFRESH_TRANSIENT,
          'Retry the operation. If it continues to fail, re-authenticate via your MCP host application.',
          { sanitized_message: sanitizeErrorMessage(msg) },
        );
      } finally {
        this.botRefreshPromise = null;
      }
    })();
    return this.botRefreshPromise;
  }

  /**
   * Returns the current user token, refreshing if needed. Returns null if
   * no user token exists. A failed refresh throws, so a user-only tool says
   * "try again" rather than "reconnect". Only `forRead` turns one
   * of USER_REFRESH_BOT_READ_CODES into null, so the read uses the bot token.
   * Auth rejection, confirmed disconnect, persistence and token-file errors
   * always propagate.
   */
  async getUserToken(options: { forRead?: boolean } = {}): Promise<string | null> {
    try {
      return await this.acquireUserToken();
    } catch (err) {
      if (options.forRead && err instanceof ConnectorError && USER_REFRESH_BOT_READ_CODES.includes(err.code)) return null;
      throw err;
    }
  }

  private async acquireUserToken(): Promise<string | null> {
    const { readError, useCurrentToken } = await this.tokensForRequest('user');
    const tokens = this.cachedTokens;
    if (!tokens?.userToken) {
      if (readError) throw readError;
      return null;
    }

    if (useCurrentToken && this.usableSlotTokens('user', tokens)) return tokens.userToken;

    if (!tokens.userRefreshToken) return tokens.userToken;

    if (!this.isExpired(tokens.userExpiresAt)) return tokens.userToken;

    if (readError) throw readError;

    if (isRefreshDisabled()) {
      throw new ConnectorError(
        'Slack user token expired and refresh is disabled on this surface.',
        TOKEN_EXPIRED_REFRESH_DISABLED,
        'Re-authenticate the Slack workspace via your MCP host application. The OS is the sole refresh authority for this MCP.',
      );
    }

    const refreshToken = tokens.userRefreshToken;

    if (this.userRefreshPromise) return this.userRefreshPromise;

    const revision = this.refreshRevision('user');
    logRefreshEvent('refresh_attempt', { teamId: this.teamId, tokenType: 'user' });
    this.userRefreshPromise = (async () => {
      try {
        const refresh = await this.coordinatedRefresh(refreshToken, 'user', tokens, revision);
        if (refresh.kind === 'usable') return refresh.accessToken;
        const result = refresh.tokens;
        // Retain the rotation on an inconclusive read, but never save until
        // disk ownership is known. The next request retries observation first.
        if (revision === this.refreshRevision('user') && this.cachedTokens) {
          this.cachedTokens = {
            ...this.cachedTokens,
            userToken: result.accessToken,
            userRefreshToken: result.refreshToken,
            userExpiresAt: result.expiresAt,
          };
          this.persistPending = true;
        }
        await this.loadTokens();
        if (revision !== this.refreshRevision('user')) {
          await this.publishRenewal('user');
          if (!this.cachedTokens) {
            throw new ConnectorError(
              'Slack connection was removed during user token refresh.',
              'NO_TOKEN',
              'Re-authenticate the Slack workspace via your MCP host application to provision tokens.',
            );
          }
          // Release the old flight before resolving the replacement connection.
          this.userRefreshPromise = null;
          return this.acquireUserToken();
        }
        const updated = this.cachedTokens!;
        await this.saveTokens(updated);
        await this.publishRenewal('user');
        logRefreshEvent('refresh_success', {
          teamId: this.teamId,
          tokenType: 'user',
          outcomeCode: 'success',
        });
        return result.accessToken;
      } catch (err) {
        // Persistence failure: rotated tokens survive in cachedTokens (set
        // by saveTokens BEFORE the write attempt). Re-throw distinctly so
        // the caller sees the persistence failure and can retry saving later.
        if (err instanceof ConnectorError && err.code === 'TOKEN_PERSIST_FAILED') {
          logRefreshEvent('refresh_failure', {
            teamId: this.teamId,
            tokenType: 'user',
            outcomeCode: 'success',
            message: 'rotated tokens cached in memory only (persist failed)',
          });
          throw err;
        }

        if (err instanceof ConnectorError) {
          logRefreshEvent('refresh_failure', {
            teamId: this.teamId,
            tokenType: 'user',
            outcomeCode: err.code as RefreshOutcomeCode,
            slackErrorCode: typeof err.extra?.slack_error_code === 'string' ? err.extra.slack_error_code : undefined,
            retryAfterSeconds: typeof err.extra?.retry_after_seconds === 'number' ? err.extra.retry_after_seconds : undefined,
            message: err.message,
          });
          throw err;
        }

        const msg = err instanceof Error ? err.message : String(err);
        logRefreshEvent('refresh_failure', {
          teamId: this.teamId,
          tokenType: 'user',
          outcomeCode: REFRESH_TRANSIENT,
          message: msg,
        });
        throw new ConnectorError(
          'Slack user token refresh failed unexpectedly.',
          REFRESH_TRANSIENT,
          'Retry the operation in a few seconds.',
        );
      } finally {
        this.userRefreshPromise = null;
      }
    })();
    return this.userRefreshPromise;
  }

  private renewalIdentity(slot: TokenSlot) {
    // The suffix identifies a grant within the shared file, not a second file.
    return { provider: 'slack' as const, relativePath: `workspaces/${this.teamId}.json#${slot}` };
  }

  private renewalWait(): ConnectorError {
    return new ConnectorError('Slack token renewal is waiting for its coordinator.', REFRESH_TRANSIENT,
      'Retry the operation in a few seconds.');
  }

  private renewalRejected(): ConnectorError {
    return new ConnectorError('Slack token renewal requires a fresh sign-in.', REFRESH_AUTH_REJECTED,
      'Re-authenticate the Slack workspace via your MCP host application.');
  }

  private usableSlotTokens(slot: TokenSlot, tokens: SlackTokenData) {
    const expiresAt = tokens[`${slot}ExpiresAt`];
    return tokens[`${slot}Token`] && (expiresAt == null || expiresAt > Date.now())
      ? { accessToken: tokens[`${slot}Token`]!, refreshToken: tokens[`${slot}RefreshToken`], expiresAt } : null;
  }

  private publishRenewal(slot: TokenSlot): Promise<void> {
    const existing = this.publicationFlights.get(slot);
    if (existing) return existing;
    const flight = this.performPublication(slot).finally(() => {
      this.publicationFlights.delete(slot);
    });
    this.publicationFlights.set(slot, flight);
    return flight;
  }

  private async performPublication(slot: TokenSlot): Promise<void> {
    const operation = this.renewalOperations.get(slot);
    if (!this.renewalClient || !operation?.publication) return;
    const publication = operation.publication;
    if (publication.outcome.kind === 'success') {
      if (operation.revision !== this.refreshRevision(slot)) {
        // A disconnect/replacement won. Never publish old tokens as its successor.
        publication.outcome = { kind: 'uncertain' };
      } else if (this.persistPending || this.cachedTokens?.[`${slot}Token`] !== publication.outcome.tokens.accessToken
        || this.cachedTokens?.[`${slot}RefreshToken`] !== publication.outcome.tokens.refreshToken
        || this.cachedTokens?.[`${slot}ExpiresAt`] !== (publication.outcome.tokens.expiresAt ?? undefined)) {
        return; // The authoritative file must contain the rotation before publication.
      }
    }
    const result = await this.renewalClient.publishRefresh(this.renewalIdentity(slot), publication.permit, publication.outcome);
    if (result !== 'wait' && this.renewalOperations.get(slot) === operation) this.renewalOperations.delete(slot);
    if (result === 'needs_re_sign_in') throw this.renewalRejected();
    if (result === 'conflict' || result === 'invalid') throw this.renewalWait();
  }

  private async coordinatedRefresh(refreshToken: string, slot: TokenSlot, tokens: SlackTokenData, revision: number): Promise<RefreshResult> {
    const client = this.renewalClient;
    if (!client) return { kind: 'rotation', tokens: await this.refreshToken(refreshToken, slot, tokens) };
    let operation = this.renewalOperations.get(slot);
    if (operation?.publication) {
      // tokensForRequest already retried publication; do not dispatch while it is owed.
      const usable = this.usableSlotTokens(slot, tokens);
      if (usable) return { kind: 'usable', accessToken: usable.accessToken };
      throw this.renewalWait();
    }
    if (!operation || operation.revision !== revision) {
      operation = { opId: randomUUID(), revision };
      this.renewalOperations.set(slot, operation);
    }
    const admission = await client.beforeRefresh({ identity: this.renewalIdentity(slot), opId: operation.opId,
      tokens: { accessToken: tokens[`${slot}Token`]!, refreshToken, expiresAt: tokens[`${slot}ExpiresAt`] ?? null } });
    if (admission.kind === 'wait') {
      if (admission.publication) {
        const { outcome, ...permit } = admission.publication;
        operation.publication = { permit, outcome };
      }
      const usable = this.usableSlotTokens(slot, tokens);
      if (usable) return { kind: 'usable', accessToken: usable.accessToken };
      throw this.renewalWait();
    }
    if (admission.kind !== 'permit') this.renewalOperations.delete(slot);
    if (admission.kind === 'needs_re_sign_in') throw this.renewalRejected();
    if (admission.kind === 'current') {
      return { kind: 'rotation', tokens: { accessToken: admission.tokens.accessToken,
        refreshToken: admission.tokens.refreshToken ?? refreshToken, expiresAt: admission.tokens.expiresAt ?? undefined } };
    }
    if (admission.kind === 'legacy') return { kind: 'rotation', tokens: await this.refreshToken(refreshToken, slot, tokens) };
    let outcome: RenewalOutcome = { kind: 'not_dispatched' };
    try {
      await this.loadTokens();
      if (revision !== this.refreshRevision(slot) || !admission.tokens.refreshToken) throw this.renewalWait();
      const result = await this.refreshToken(admission.tokens.refreshToken, slot, tokens,
        { coordinated: true, onDispatch: () => { outcome = { kind: 'uncertain' }; } });
      operation.publication = { permit: admission.permit, outcome: { kind: 'success', tokens: result } };
      return { kind: 'rotation', tokens: result };
    } catch (error) {
      if (error instanceof ConnectorError) {
        if (error.code === REFRESH_AUTH_REJECTED) outcome = { kind: 'rejected' };
        else if (error.code === REFRESH_RATE_LIMITED || typeof error.extra?.http_status === 'number'
          && error.extra.http_status >= 400 && error.extra.http_status < 500) outcome = { kind: 'not_dispatched' };
      }
      operation.publication = { permit: admission.permit, outcome };
      await this.publishRenewal(slot);
      throw error;
    }
  }

  private async refreshToken(
    refreshToken: string,
    tokenType: 'bot' | 'user',
    tokens: SlackTokenData,
    options: { coordinated: boolean; onDispatch?: () => void } = { coordinated: false },
  ): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
    // A rotating token needs refreshing but the host did not wire OAuth client
    // credentials. We cannot complete the refresh, so fail loud with a
    // re-auth-directing error rather than sending an empty client_id/secret to
    // Slack (which returns an opaque invalid_client). Non-rotating tokens never
    // reach this method (getBotToken/getUserToken return before refresh).
    const credentials = tokens.clientId && tokens.clientSecret
      ? { clientId: tokens.clientId, clientSecret: tokens.clientSecret }
      : tokens.appKind === 'own' ? null : { clientId: this.clientId, clientSecret: this.clientSecret };
    if (!credentials?.clientId || !credentials.clientSecret) {
      throw new ConnectorError(
        'Slack token needs refreshing but no OAuth client credentials are configured on this surface.',
        REFRESH_NO_CLIENT_CREDENTIALS,
        'Re-authenticate the Slack workspace via your MCP host application to provision fresh tokens.',
      );
    }

    const params = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    // Compose cohort timeout into raw fetch so the request can never hang
    // indefinitely on a network stall (postmortem 260421 invariant).
    let response: Response;
    try {
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      options.onDispatch?.();
      response = await globalThis.fetch('https://slack.com/api/oauth.v2.access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal,
      });
    } catch (err) {
      // Network error / abort / DNS — transient. Keep the cached tokens;
      // caller may retry.
      const msg = err instanceof Error ? err.message : String(err);
      throw new ConnectorError(
        `Slack ${tokenType} token refresh transient network error.`,
        REFRESH_TRANSIENT,
        'Retry the operation in a few seconds. If failures persist, check connectivity to slack.com.',
        { sanitized_message: sanitizeErrorMessage(msg) },
      );
    }

    if (!response.ok) {
      // HTTP-level failures: 429 → rate-limited; 5xx → transient; other → transient + body.
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        // ignore — body unreadable
      }
      const sanitizedBody = sanitizeErrorMessage(bodyText).slice(0, 500);
      if (response.status === 429) {
        const retryAfterHeader = response.headers.get('retry-after');
        const retryAfterSeconds = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
        const extra: Record<string, unknown> = { http_status: 429 };
        if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
          extra.retry_after_seconds = retryAfterSeconds;
        }
        throw new ConnectorError(
          `Slack ${tokenType} token refresh rate-limited.`,
          REFRESH_RATE_LIMITED,
          Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
            ? `Wait ${retryAfterSeconds} seconds before retrying.`
            : 'Wait a moment before retrying.',
          extra,
        );
      }
      if (options.coordinated && response.status >= 400 && response.status < 500) {
        let body: unknown;
        try { body = JSON.parse(bodyText); } catch { /* The HTTP error below reports unreadable bodies. */ }
        const rejection = z.object({ error: z.string() }).safeParse(body);
        if (rejection.success && SLACK_REFRESH_AUTH_REJECTED_ERRORS.includes(rejection.data.error)) {
          throw new ConnectorError(`Slack ${tokenType} token refresh rejected by Slack: ${rejection.data.error}.`,
            REFRESH_AUTH_REJECTED, 'Re-authenticate the Slack workspace via your MCP host application.',
            { slack_error_code: rejection.data.error });
        }
      }
      if (response.status >= 500 && response.status <= 599) {
        throw new ConnectorError(
          `Slack ${tokenType} token refresh upstream error (HTTP ${response.status}).`,
          REFRESH_TRANSIENT,
          'Slack returned a server error. Retry the operation in a few seconds.',
          { http_status: response.status, body: sanitizedBody },
        );
      }
      throw new ConnectorError(
        `Slack ${tokenType} token refresh HTTP error (HTTP ${response.status}).`,
        REFRESH_TRANSIENT,
        'Retry the operation. If failures persist, re-authenticate via your MCP host application.',
        { http_status: response.status, body: sanitizedBody },
      );
    }

    let data: {
      ok?: boolean;
      error?: string;
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    try {
      const body: unknown = await response.json();
      data = options.coordinated ? z.object({ ok: z.boolean().optional(), error: z.string().optional(),
        access_token: z.string().min(1).optional(), refresh_token: z.string().min(1).optional(),
        expires_in: z.number().finite().positive().optional() }).parse(body) : body as typeof data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ConnectorError(
        `Slack ${tokenType} token refresh returned non-JSON body.`,
        REFRESH_MALFORMED_RESPONSE,
        'Slack returned an unexpected response. Retry; if it persists, re-authenticate via your MCP host application.',
        { sanitized_message: sanitizeErrorMessage(msg) },
      );
    }

    if (data.ok === false) {
      const slackError = data.error ?? 'unknown';
      if (SLACK_REFRESH_AUTH_REJECTED_ERRORS.includes(slackError)) {
        throw new ConnectorError(
          `Slack ${tokenType} token refresh rejected by Slack: ${slackError}.`,
          REFRESH_AUTH_REJECTED,
          'Slack rejected the refresh token. Re-authenticate the Slack workspace via your MCP host application.',
          { slack_error_code: slackError },
        );
      }
      // Unknown Slack error code — treat as transient so we don't burn
      // tokens on a Slack-side transient outage; ops can investigate via
      // structured logs.
      throw new ConnectorError(
        `Slack ${tokenType} token refresh failed: ${slackError}.`,
        REFRESH_TRANSIENT,
        'Slack returned an error. Retry; if it persists, re-authenticate via your MCP host application.',
        { slack_error_code: slackError },
      );
    }

    if (!data.access_token) {
      throw new ConnectorError(
        `Slack ${tokenType} token refresh response missing access_token.`,
        REFRESH_MALFORMED_RESPONSE,
        'Slack returned an unexpected response. Re-authenticate via your MCP host application.',
        { ok: data.ok ?? false },
      );
    }

    if (options.coordinated && !data.refresh_token) {
      throw new ConnectorError(`Slack ${tokenType} token refresh response missing refresh_token.`,
        REFRESH_MALFORMED_RESPONSE, 'Slack returned an unexpected response. Retry the operation in a few seconds.');
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: Date.now() + (data.expires_in ?? 43200) * 1000,
    };
  }

  private async saveTokens(tokens: SlackTokenData): Promise<void> {
    const tokenPath = this.getTokenPath();
    const dir = path.dirname(tokenPath);
    // Cache before ALL persistence I/O, including mkdir.
    this.cachedTokens = tokens;
    this.persistPending = true;

    // Atomic + durable write: temp file in the same directory, fsync the
    // file, rename to the final path, fsync the parent dir (POSIX). § 5.1
    // requires fsync because rename() returning is not enough — without
    // fsync a power loss between rename and journal commit can leave the
    // disk holding an empty/partial file.
    const tmpPath = `${tokenPath}.tmp.${process.pid}.${Date.now()}`;
    const payload = JSON.stringify(tokens, null, 2);
    let createdTemp = false;
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // openSync(mode=0o600) creates the file with 0600 even on filesystems
      // that ignore the writeFileSync mode option.
      // 'wx' (O_CREAT|O_EXCL): fail rather than reuse or follow anything
      // already at the temp path.
      const fd = fs.openSync(tmpPath, 'wx', 0o600);
      createdTemp = true;
      try {
        // Loop until the entire payload is written. fs.writeSync(fd, string)
        // historically returns the number of bytes written and CAN short-write
        // on some platforms / signal interruptions. Looping is the safe pattern
        // — a short write that we ignore would leave a truncated-but-fsynced
        // file that survives the rename and surfaces as TOKEN_FILE_CORRUPT
        // on next load.
        const buf = Buffer.from(payload, 'utf8');
        let written = 0;
        while (written < buf.length) {
          const n = fs.writeSync(fd, buf, written, buf.length - written);
          if (n <= 0) {
            throw new Error(
              `writeSync returned ${n} after writing ${written}/${buf.length} bytes`,
            );
          }
          written += n;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // Belt-and-braces: openSync mode is usually honoured but some Node
      // versions / filesystems still benefit from an explicit chmod.
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort — Windows may reject chmod on some filesystems.
      }
      fs.renameSync(tmpPath, tokenPath);
      // MED-2: explicit chmod on the FINAL path. rename() preserves the
      // source mode, but if a tokenPath already exists from a prior buggy
      // write (or a host-side bundled connector wrote with a different
      // umask) its mode could leak through. Chmod after rename closes
      // that gap.
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // Windows: chmod on some filesystems is a no-op or unsupported.
      }
      // Optional: fsync the parent directory for full POSIX durability.
      // Windows does not support fsync(directory) — accept and continue.
      try {
        const dirFd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // Windows or filesystem without dir-fsync — accept.
      }
      this.lastDiskSignature = JSON.stringify(connectionCredentials(tokens));
      for (const slot of ['bot', 'user'] as const) {
        this.diskSlotSignatures[slot] = JSON.stringify(slotCredentials(tokens, slot));
      }
      this.persistPending = false;
    } catch (err) {
      // Best-effort cleanup of the temp file, only if this call created it:
      // an entry already at the temp path is not ours to delete. Don't mask
      // the original error.
      try {
        if (createdTemp) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[slack-mcp] Token persist FAILED for team ${this.teamId} (tokens kept in memory only): ${sanitizeErrorMessage(msg)}`,
      );
      throw new ConnectorError(
        'Failed to persist refreshed Slack tokens to disk.',
        'TOKEN_PERSIST_FAILED',
        'Tokens are still cached in memory for this process. Retry the operation; the host can refresh persistently when disk access recovers.',
      );
    }
  }
}
