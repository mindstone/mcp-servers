import { xeroCall, type XeroCallAuth } from "./call-context.js";
import axios from "axios";
import { getRenewalCoordinator } from "../auth/token-grant.js";
import dotenv from "dotenv";
import {
  IXeroClientConfig,
  Organisation,
  TokenSet,
  XeroClient,
} from "xero-node";

import { formatError } from "../helpers/format-error.js";
import {
  findMissingScopes,
  isInvalidScopeError,
} from "../helpers/find-missing-scopes.js";
import {
  formatMissingScopesMessage,
  formatTokenRequestError,
} from "../helpers/format-token-error.js";
import { XERO_CUSTOM_CONNECTION_SCOPE } from "./xero-scopes.js";

import {
  ClientKeys,
  TokenGrantFailure,
  XERO_REQUEST_TIMEOUT_MS,
  describeRefreshFailure,
  fetchFirstTenantId,
  requestRefreshGrant,
  persistRefreshToken,
} from "../auth/token-grant.js";
import { XeroConnectorError } from "../helpers/connector-error.js";
import { refusedAccessToken } from "../vendor/renewalCoordinatorClient.js";
import { configureSdkAxios, loadSdkAxios } from "./sdk-axios.js";

dotenv.config();

// Bound this connector's own axios requests, then xero-node's, which go
// through a separate CommonJS copy of axios (see sdk-axios.ts).
axios.defaults.timeout = XERO_REQUEST_TIMEOUT_MS;

const client_id = process.env.XERO_CLIENT_ID;
const client_secret = process.env.XERO_CLIENT_SECRET;
const bearer_token = process.env.XERO_CLIENT_BEARER_TOKEN;
const refresh_token = process.env.XERO_REFRESH_TOKEN;
const grant_type = "client_credentials";

/**
 * How this connector signs in to Xero, first match wins:
 * - "bearer": XERO_CLIENT_BEARER_TOKEN, used as given.
 * - "refresh-token": a Web app the person signed in to ("Sign in with Xero"),
 *   whose refresh token the host saved as XERO_REFRESH_TOKEN.
 * - "custom-connection": a Xero Custom Connection (client credentials).
 */
export type XeroAuthMode = "bearer" | "refresh-token" | "custom-connection";

export const xeroAuthMode: XeroAuthMode = bearer_token
  ? "bearer"
  : refresh_token && client_id && client_secret
    ? "refresh-token"
    : "custom-connection";

if (!bearer_token && (!client_id || !client_secret)) {
  throw Error("Environment Variables not set - please check your .env file");
}

export abstract class MCPXeroClient extends XeroClient {
  public tenantId: string;
  private shortCode = "";
  private authenticating?: Promise<XeroCallAuth>;
  private lastSnapshot?: { tokens: ReturnType<XeroClient["readTokenSet"]>; auth: XeroCallAuth };

  protected constructor(config?: IXeroClientConfig) {
    super(config);
    this.tenantId = "";
  }

  protected abstract prepareAuthentication(): Promise<void>;

  public async authenticate(): Promise<void> {
    const call = xeroCall.getStore();
    if (call?.auth) return;
    if (!this.authenticating) {
      // Finish the shared sign-in and capture its company and tokens together.
      this.authenticating = xeroCall.exit(async () => {
        await this.prepareAuthentication();
        const tokens = this.readTokenSet();
        if (this.lastSnapshot?.tokens !== tokens || this.lastSnapshot?.auth.tenantId !== this.tenantId) {
          const client = new XeroClient();
          client.setTokenSet(tokens);
          this.lastSnapshot = { tokens, auth: { client, tenantId: this.tenantId } };
        }
        return this.lastSnapshot.auth;
      }).finally(() => { this.authenticating = undefined; });
    }
    const auth = await this.authenticating;
    if (call) call.auth = auth;
  }

  protected clearCompany(): void {
    this.tenantId = "";
    this.shortCode = "";
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override async updateTenants(fullOrgDetails?: boolean): Promise<any[]> {
    await super.updateTenants(fullOrgDetails);
    // The latest list decides: a company this token no longer reaches must not
    // linger from an earlier lookup.
    this.tenantId = this.tenants?.[0]?.tenantId ?? "";
    return this.tenants;
  }

  private async getOrganisation(): Promise<Organisation> {
    const auth = xeroCall.getStore()?.auth;
    const api = auth?.client.accountingApi ?? this.accountingApi;
    const organisationResponse = await api.getOrganisations(auth?.tenantId ?? this.tenantId);

    const organisation = organisationResponse.body.organisations?.[0];

    if (!organisation) {
      throw new XeroConnectorError("Failed to retrieve organisation");
    }

    return organisation;
  }

  public async getShortCode(): Promise<string | undefined> {
    try {
      await this.authenticate();
      const auth = xeroCall.getStore()?.auth;
      const cached = auth ? auth.shortCode : this.shortCode;
      if (cached) return cached;
      const organisation = await this.getOrganisation();
      const shortCode = organisation.shortCode ?? "";
      if (auth) auth.shortCode = shortCode;
      else this.shortCode = shortCode;
      return shortCode;
    } catch (error: unknown) {
      throw new XeroConnectorError(
        `Failed to get Organisation short code: ${formatError(error)}`,
      );
    }
  }
}

/**
 * Xero refused the client-credentials grant for these keys. A Web app's keys
 * get this (only a Custom Connection may use that grant), so "Sign in with
 * Xero" is the way in.
 */
export class XeroClientCredentialsRefusedError extends XeroConnectorError {
  constructor(message: string) {
    super(message);
    this.name = "XeroClientCredentialsRefusedError";
  }
}

/**
 * Only a 400 or 401 can mean the keys were refused. A rate limit, timeout or
 * outage is a try-again, even if its body carries one of these codes, so it
 * never opens the browser to sign in again.
 */
function isClientCredentialsRefused(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  const status = error.response?.status;
  if (status !== 400 && status !== 401) return false;
  const code = (error.response?.data as { error?: unknown } | undefined)?.error;
  return code === "unauthorized_client" || code === "invalid_client";
}

export class CustomConnectionsXeroClient extends MCPXeroClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private tokenObtainedAt: number = 0;
  private tokenExpiresInMs: number = 0;

  private static readonly REFRESH_BUFFER_MS = 5 * 60 * 1000; // refresh 5 min before expiry

  constructor(config: {
    clientId: string;
    clientSecret: string;
    grantType: string;
  }) {
    super(config);
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
  }

  private isTokenValid(): boolean {
    if (this.tokenExpiresInMs === 0) return false;
    const elapsed = Date.now() - this.tokenObtainedAt;
    return elapsed < this.tokenExpiresInMs - CustomConnectionsXeroClient.REFRESH_BUFFER_MS;
  }

  private requestToken(scope: string, signal?: AbortSignal) {
    const credentials = Buffer.from(
      `${this.clientId}:${this.clientSecret}`,
    ).toString("base64");
    return axios.post(
      "https://identity.xero.com/connect/token",
      `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
      {
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        // Never follow a redirect with the app's keys (see token-grant.ts).
        maxRedirects: 0,
        signal,
      },
    );
  }

  public async getClientCredentialsToken(): Promise<TokenSet> {
    try {
      const response = await this.requestToken(XERO_CUSTOM_CONNECTION_SCOPE);

      // Get the tenant ID from the connections endpoint
      const token = response.data.access_token;
      const connectionsResponse = await axios.get(
        "https://api.xero.com/connections",
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          maxRedirects: 0,
        },
      );

      if (connectionsResponse.data && connectionsResponse.data.length > 0) {
        this.tenantId = connectionsResponse.data[0].tenantId;
      }

      return response.data;
    } catch (error) {
      if (isInvalidScopeError(error)) {
        const missing = await findMissingScopes((scope, signal) =>
          this.requestToken(scope, signal),
        );
        if (missing) throw new XeroConnectorError(formatMissingScopesMessage(missing));
      }
      if (isClientCredentialsRefused(error)) {
        throw new XeroClientCredentialsRefusedError(formatTokenRequestError(error));
      }
      throw new XeroConnectorError(formatTokenRequestError(error));
    }
  }

  protected async prepareAuthentication() {
    if (this.isTokenValid()) return;

    const tokenResponse = await this.getClientCredentialsToken();

    this.tokenObtainedAt = Date.now();
    if (tokenResponse.expires_in) {
      this.tokenExpiresInMs = tokenResponse.expires_in * 1000;
    }

    this.setTokenSet({
      access_token: tokenResponse.access_token,
      expires_in: tokenResponse.expires_in,
      token_type: tokenResponse.token_type,
    });
  }
}

/** A refresh-token grant that failed; `failure` says why, in standard OAuth terms. */
export class XeroRefreshError extends XeroConnectorError {
  constructor(public readonly failure: TokenGrantFailure) {
    super(describeRefreshFailure(failure));
    this.name = "XeroRefreshError";
  }
}

/** Where the host saves a rotated refresh token, so a restart keeps the sign-in. */
export const UPDATE_REFRESH_TOKEN_PATH = "/bundled/xero/update-refresh-token";

/**
 * A Xero Web app the person signed in to. Xero access tokens last 30 minutes
 * and every refresh hands back a new refresh token, so refreshes run one at
 * a time and each new refresh token is adopted at once and sent to the host.
 */
export class RefreshTokenXeroClient extends MCPXeroClient {
  private static readonly REFRESH_BUFFER_MS = 5 * 60 * 1000;

  private readonly keys: ClientKeys;
  private currentRefreshToken: string;
  private savedRefreshToken: string;
  private accessToken = "";
  private rejectedAccessToken?: string;
  private accessExpiresAt = 0;
  private resolvingReplacementCompany = false;
  private pendingTokenSet?: Parameters<MCPXeroClient["setTokenSet"]>[0];

  constructor(keys: ClientKeys, refreshToken: string) {
    super();
    this.keys = keys;
    this.currentRefreshToken = refreshToken;
    this.savedRefreshToken = refreshToken;
  }

  /**
   * Ready means a live access token and a resolved company. A caller that
   * arrives while a refresh or company lookup is running waits for it.
   */
  protected async prepareAuthentication(): Promise<void> {
    if (this.tenantId && !this.accessTokenNeedsRefresh()) return;
    await this.refresh();
  }

  rejectAccessToken(token: string): void {
    if (token === this.accessToken) this.rejectedAccessToken = token;
  }

  private accessTokenNeedsRefresh(): boolean {
    return this.rejectedAccessToken !== undefined || Date.now() >= this.accessExpiresAt - RefreshTokenXeroClient.REFRESH_BUFFER_MS;
  }

  private async refresh(): Promise<void> {
    if (this.accessTokenNeedsRefresh()) {
      const replaces = this.savedRefreshToken;
      const grantRefreshToken = this.currentRefreshToken;
      const save = async (token: string, spentRefreshToken: string) => {
        const result = await persistRefreshToken(token, replaces, spentRefreshToken);
        if (result.success) {
          this.savedRefreshToken = token;
          if (this.currentRefreshToken === spentRefreshToken) {
            this.currentRefreshToken = token;
          }
        }
        return result;
      };
      const coordinated = !!getRenewalCoordinator();
      const result = await requestRefreshGrant(this.keys, grantRefreshToken, save, () => this.rejectedAccessToken);
      if (!result.ok) throw new XeroRefreshError(result.failure);

      const { token } = result;
      const refused = token.access_token === this.rejectedAccessToken;
      if (this.accessToken && result.adoptedHostSignIn && (token.access_token !== this.accessToken
        || token.refresh_token !== this.currentRefreshToken)) {
        this.clearCompany();
        this.resolvingReplacementCompany = true;
      }
      const rotated = !!token.refresh_token && token.refresh_token !== this.currentRefreshToken;
      if (token.refresh_token) this.currentRefreshToken = token.refresh_token;
      this.pendingTokenSet = {
        access_token: token.access_token,
        expires_in: token.expires_in,
        token_type: token.token_type,
        refresh_token: this.currentRefreshToken,
      };
      this.accessToken = token.access_token;
      this.rejectedAccessToken = undefined;
      this.accessExpiresAt = Date.now() + token.expires_in * 1000;
      if (rotated && !coordinated) {
        void save(this.currentRefreshToken, grantRefreshToken).then(result => {
          if (!result.success && !result.superseded) console.error('Xero: the renewed sign-in was not saved; it lasts until this connector restarts.');
        }, () => {
          console.error('Xero: the renewed sign-in could not be saved; it lasts until this connector restarts.');
        });
      }
      if (refused) {
        this.rejectAccessToken(token.access_token);
        throw new XeroRefreshError(refusedAccessToken.failure);
      }
    }

    // A failed lookup leaves tenantId empty, so the next call looks again
    // with the same access token (and the refresh token it already adopted).
    if (!this.tenantId) {
      let tenantId: string;
      try {
        tenantId = await fetchFirstTenantId(this.accessToken, token => this.rejectAccessToken(token));
      } catch (error) {
        if (this.resolvingReplacementCompany && error instanceof XeroConnectorError) {
          throw new XeroConnectorError(`${error.message} If this continues, click Connect on the Xero connector to sign in again.`);
        }
        throw error;
      }
      if (!tenantId) {
        throw new XeroConnectorError(
          "Your Xero sign-in has no company connected. Click Connect on the Xero connector and pick a company on Xero's page.",
        );
      }
      this.tenantId = tenantId;
      this.resolvingReplacementCompany = false;
    }
    if (this.pendingTokenSet) {
      this.setTokenSet(this.pendingTokenSet);
      this.pendingTokenSet = undefined;
    }
  }
}

class BearerTokenXeroClient extends MCPXeroClient {
  private readonly bearerToken: string;

  constructor(config: { bearerToken: string }) {
    super();
    this.bearerToken = config.bearerToken;
  }

  protected async prepareAuthentication(): Promise<void> {
    this.setTokenSet({
      access_token: this.bearerToken,
    });

    await this.updateTenants();
  }
}

function createClient(): MCPXeroClient {
  switch (xeroAuthMode) {
    case "bearer":
      return new BearerTokenXeroClient({ bearerToken: bearer_token! });
    case "refresh-token":
      return new RefreshTokenXeroClient(
        { clientId: client_id!, clientSecret: client_secret! },
        refresh_token!,
      );
    case "custom-connection":
      return new CustomConnectionsXeroClient({
        clientId: client_id!,
        clientSecret: client_secret!,
        grantType: grant_type,
      });
  }
}

// A tool keeps the SDK APIs and tenant selected by its first authentication.
export const xeroClient = new Proxy(createClient(), {
  get(client, property, receiver) {
    const auth = xeroCall.getStore()?.auth;
    if (auth) {
      if (property === "tenantId") return auth.tenantId;
      if (property === "accountingApi" || property === "payrollNZApi") return auth.client[property];
    }
    return Reflect.get(client, property, receiver);
  },
});

configureSdkAxios(loadSdkAxios(), token => {
  if (xeroClient instanceof RefreshTokenXeroClient) xeroClient.rejectAccessToken(token);
});
