/**
 * Xero's OAuth 2.0 token endpoint, for the two grants this connector makes:
 * client credentials (a Custom Connection) and refresh token (a Web app the
 * person signed in to with "Sign in with Xero").
 *
 * Only the standard OAuth error code from a failed grant is ever used:
 * `error_description` and other fields can echo what was sent.
 *
 * Both requests refuse redirects: fetch would otherwise resend the refresh
 * token (in the body) or the access token (in the header) to wherever a
 * redirect points. A redirect fails as a network error instead.
 */

import { ConnectorRenewal, coordinateRefreshGrant, renewalGrantKey } from "../vendor/renewalCoordinatorClient.js";
import { bridgeRequest } from "./bridge.js";
import { z } from "zod";
import { XeroConnectorError } from "../helpers/connector-error.js";

let renewal: ConnectorRenewal | undefined;
let renewalInitialized = false;
export function getRenewalCoordinator(): ConnectorRenewal | undefined {
  if (!renewalInitialized) {
    renewalInitialized = true;
    const statePath = process.env.MCP_RENEWAL_COORDINATOR_STATE;
    renewal = statePath ? new ConnectorRenewal(statePath, '[xero]') : undefined;
  }
  return renewal;
}

export const XERO_TOKEN_URL = "https://identity.xero.com/connect/token";
export const XERO_CONNECTIONS_URL = "https://api.xero.com/connections";

/** How long any one request to Xero may take before it is abandoned. */
export const XERO_REQUEST_TIMEOUT_MS = 30_000;

/** The OAuth 2.0 error codes (RFC 6749 §5.2). */
const OAUTH_ERROR_CODES = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
] as const;

export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  token_type?: string;
  refresh_token?: string;
}

export type TokenGrantFailure =
  | { kind: "retry" }
  | { kind: "timeout" }
  | { kind: "network" }
  | { kind: "http"; status: number; code?: OAuthErrorCode }
  | { kind: "malformed"; status: number };

export type TokenGrantResult =
  | { ok: true; token: TokenResponse; adoptedHostSignIn?: boolean }
  | { ok: false; failure: TokenGrantFailure };

export interface ClientKeys {
  clientId: string;
  clientSecret: string;
}

function parseTokenResponse(data: unknown): TokenResponse | null {
  const d = data as Partial<TokenResponse> | null;
  if (typeof d?.access_token !== "string" || d.access_token.length === 0) return null;
  if (typeof d.expires_in !== "number" || !(d.expires_in > 0)) return null;
  if (d.refresh_token !== undefined && (typeof d.refresh_token !== "string" || d.refresh_token.length === 0)) {
    return null;
  }
  return {
    access_token: d.access_token,
    expires_in: d.expires_in,
    token_type: typeof d.token_type === "string" ? d.token_type : undefined,
    refresh_token: d.refresh_token,
  };
}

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

let rejectedGrant: { key: string; result: TokenGrantResult } | undefined;
export async function persistRefreshToken(refreshToken: string, baseline: string, spentRefreshToken: string) {
  const result = await bridgeRequest('/bundled/xero/update-refresh-token', { refreshToken, replaces: [...new Set([baseline, spentRefreshToken])] });
  const superseded = !result.success && result.code === 'superseded';
  if (superseded) console.error('Xero: renewed sign-in was replaced by a newer sign-in; nothing was saved.');
  return { ...result, superseded };
}

/** One refresh-token grant; the caller adopts the result. */
export async function requestRefreshGrant(
  keys: ClientKeys,
  refreshToken: string,
  save: (token: string, spentRefreshToken: string) => Promise<{ success: boolean; superseded?: boolean }> =
    (token, spentRefreshToken) => persistRefreshToken(token, refreshToken, spentRefreshToken),
  getRejectedAccessToken?: () => string | undefined,
): Promise<TokenGrantResult> {
  const keyForGrant = (token: string) => renewalGrantKey(keys.clientId, keys.clientSecret, token);
  const renewal = getRenewalCoordinator();
  if (renewal) {
    return coordinateRefreshGrant(renewal,
      { catalogId: 'xero', envKey: 'XERO_REFRESH_TOKEN' }, refreshToken,
      (token, dispatched) => requestRefreshGrantDirect(keys, token, dispatched),
      save, 1800, { grantKey: keyForGrant, getRejectedAccessToken });
  }
  const grantKey = keyForGrant(refreshToken);
  if (refreshToken && rejectedGrant?.key === grantKey) return rejectedGrant.result;
  const result = await requestRefreshGrantDirect(keys, refreshToken);
  if (refreshToken && !result.ok && result.failure.kind === 'http'
    && (result.failure.status === 400 || result.failure.status === 401) && result.failure.code === 'invalid_grant') {
    rejectedGrant = { key: grantKey, result };
  }
  return result;
}

export async function requestRefreshGrantDirect(keys: ClientKeys, refreshToken: string,
  dispatched: () => void = () => {}): Promise<TokenGrantResult> {
  const authHeader =
    "Basic " + Buffer.from(`${keys.clientId}:${keys.clientSecret}`).toString("base64");
  const signal = AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    dispatched();
    response = await fetch(XERO_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return { ok: false, failure: { kind: "timeout" } };
    }
    return { ok: false, failure: { kind: "network" } };
  }

  if (!response.ok) {
    const code = await oauthErrorCode(response);
    if (signal.aborted) return { ok: false, failure: { kind: "timeout" } };
    return {
      ok: false,
      failure: { kind: "http", status: response.status, code },
    };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, failure: { kind: "malformed", status: response.status } };
  }
  const token = parseTokenResponse(data);
  if (!token) {
    return { ok: false, failure: { kind: "malformed", status: response.status } };
  }
  return { ok: true, token };
}

/**
 * Codes that signing in again cannot fix: the browser sign-in uses the same
 * Client ID and Secret, and a malformed request stays malformed.
 */
const NOT_FIXED_BY_SIGNING_IN: readonly OAuthErrorCode[] = [
  "invalid_client",
  "unauthorized_client",
  "invalid_request",
  "unsupported_grant_type",
];

/**
 * Did Xero refuse the sign-in itself, so signing in again can fix it? An
 * expired or revoked sign-in (invalid_grant), or a refusal with no code, is.
 * A rate limit, a timeout, a Xero outage or wrong keys is not: opening the
 * browser for those would ask the person to redo a sign-in that cannot help.
 */
export function needsNewSignIn(failure: TokenGrantFailure): boolean {
  if (failure.kind !== "http") return false;
  if (failure.status < 400 || failure.status >= 500) return false;
  if (failure.status === 408 || failure.status === 429) return false;
  return !(failure.code && NOT_FIXED_BY_SIGNING_IN.includes(failure.code));
}

/** The words a person sees when a refresh-token grant fails. */
export function describeRefreshFailure(failure: TokenGrantFailure): string {
  switch (failure.kind) {
    case "retry":
      return "Xero sign-in renewal is temporarily unavailable. Please try again.";
    case "timeout":
      return "Xero did not answer in time. Please try again.";
    case "network":
      return "Could not reach Xero. Please check your network connection and try again.";
    case "malformed":
      return `Xero sent back an unexpected answer (HTTP ${failure.status}). Please try again.`;
    case "http":
      // A rate limit or outage first, whatever code its body carries.
      if (failure.status === 429) {
        return "Xero is rate limiting sign-in requests. Please try again in a moment.";
      }
      if (failure.status === 408 || failure.status >= 500) {
        return `Xero is having trouble right now (HTTP ${failure.status}). Please try again in a few minutes.`;
      }
      if (failure.code === "invalid_grant") {
        return "Your Xero sign-in has expired or was revoked. Open Xero in Rebel's connector settings and click Connect to sign in again.";
      }
      if (failure.code === "invalid_client" || failure.code === "unauthorized_client") {
        return "Xero did not accept the Client ID and Client Secret. Check them in Rebel's Xero connector settings, then click Connect to sign in again.";
      }
      if (failure.code === "invalid_request" || failure.code === "unsupported_grant_type") {
        return `Xero could not read the sign-in request (HTTP ${failure.status}, ${failure.code}). Please try again; if it keeps happening, update the Xero connector.`;
      }
      return `Xero refused to renew the sign-in (HTTP ${failure.status}${failure.code ? `, ${failure.code}` : ""}). Click Connect on the Xero connector to sign in again.`;
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }
}

const connectionsSchema = z.array(
  z.object({ tenantId: z.string().min(1), tenantType: z.string().optional() }),
);

/**
 * The first Xero company (tenant) this access token can reach, or "" when none.
 * Organisations come before other tenant kinds, since the Accounting API needs
 * one. Every failure is a fixed message: Xero's body text never reaches it.
 */
export async function fetchFirstTenantId(accessToken: string, onUnauthorized?: (token: string) => void): Promise<string> {
  let response: Response;
  try {
    response = await fetch(XERO_CONNECTIONS_URL, {
      redirect: "error",
      signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
  } catch (error) {
    throw new XeroConnectorError(
      error instanceof Error && error.name === "TimeoutError"
        ? "Xero took too long to list your companies. Please try again."
        : "Could not reach Xero to list your companies. Please try again.",
    );
  }
  if (!response.ok) {
    if (response.status === 401) onUnauthorized?.(accessToken);
    void response.body?.cancel().catch(() => undefined);
    throw new XeroConnectorError(`Could not list your Xero companies (HTTP ${response.status}).`);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new XeroConnectorError("Xero answered the company list with something unreadable. Please try again.");
  }
  const parsed = connectionsSchema.safeParse(data);
  if (!parsed.success) {
    throw new XeroConnectorError("Xero answered the company list in an unexpected shape. Please try again.");
  }
  const tenants = parsed.data;
  const organisation = tenants.find((t) => t.tenantType === "ORGANISATION");
  return (organisation ?? tenants[0])?.tenantId ?? "";
}
