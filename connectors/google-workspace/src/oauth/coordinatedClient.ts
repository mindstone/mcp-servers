import path from 'node:path';
import { OAuth2Client, type Credentials } from 'google-auth-library';
import { z } from 'zod';
import { ConnectorRenewal, RenewalAttemptError, RenewalWaitError, type RenewalTokens } from '../connectorRenewalClient.js';

const SavedToken = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1),
  expiry_date: z.number().finite().optional(), scope: z.string().optional(), token_type: z.string().optional(),
}).passthrough();
type SavedToken = z.infer<typeof SavedToken>;
type Credential = {
  relativePath: string;
  read: () => Promise<unknown>;
  save: (tokens: Credentials) => Promise<void>;
};
const credentials = new Map<string, Credential>();
const credentialKeys = new Map<string, string>();
let coordinator: { path: string; client: ConnectorRenewal } | undefined;

/** Register only a token already read from its account's credential file; never search other accounts. */
export function registerGoogleCredential(file: string, token: unknown,
  read: Credential['read'], save: Credential['save']): void {
  if (!process.env.GOOGLE_WORKSPACE_RENEWAL_COORDINATOR_STATE) return;
  const parsed = SavedToken.safeParse(token);
  const oldKey = credentialKeys.get(file);
  if (oldKey) credentials.delete(oldKey);
  credentialKeys.delete(file);
  if (!parsed.success) return;
  // CREDENTIALS_PATH is <provider folder>/<instance>/credentials (or the standalone credentials folder).
  const instance = path.dirname(path.dirname(file));
  const relativePath = path.basename(instance) === 'google-workspace-mcp'
    ? `credentials/${path.basename(file)}`
    : `${path.basename(instance)}/credentials/${path.basename(file)}`;
  credentials.set(parsed.data.refresh_token, { relativePath, read, save });
  credentialKeys.set(file, parsed.data.refresh_token);
}

function normalized(token: SavedToken): RenewalTokens {
  return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: token.expiry_date ?? null };
}

const RefreshResponse = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().finite(), scope: z.string().optional(), token_type: z.string().optional(),
});

/** The SDK's explicit refresh and API-request automatic refresh both enter this protected seam (10.6.2). */
export class CoordinatedOAuth2Client extends OAuth2Client {
  protected override async refreshTokenNoCache(refreshToken?: string | null) {
    const statePath = process.env.GOOGLE_WORKSPACE_RENEWAL_COORDINATOR_STATE;
    if (!statePath) return super.refreshTokenNoCache(refreshToken);
    const disabled = process.env.GOOGLE_WORKSPACE_DISABLE_REFRESH;
    if (disabled && disabled !== '0' && disabled.toLowerCase() !== 'false') throw new RenewalWaitError();
    const credential = refreshToken ? credentials.get(refreshToken) : undefined;
    if (!credential) throw new RenewalWaitError();
    const original = SavedToken.parse(await credential.read());
    if (original.refresh_token !== refreshToken) throw new RenewalWaitError();
    if (coordinator?.path !== statePath) coordinator = { path: statePath, client: new ConnectorRenewal(statePath) };
    let saved: Credentials = original;
    const result = await coordinator.client.refresh({ provider: 'google-workspace', relativePath: credential.relativePath },
      normalized(original), async (permitted, dispatched) => {
        const latest = SavedToken.safeParse(await credential.read());
        if (!latest.success || latest.data.refresh_token !== refreshToken) throw new RenewalWaitError();
        const body = new URLSearchParams({ client_id: this._clientId ?? '', client_secret: this._clientSecret ?? '',
          grant_type: 'refresh_token', refresh_token: permitted.refreshToken! });
        if (!this._clientId || !this._clientSecret) throw new RenewalWaitError();
        const signal = AbortSignal.timeout(30000);
        dispatched();
        const response = await globalThis.fetch(this.endpoints.oauth2TokenUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal,
        });
        const data: unknown = await response.json();
        if (!response.ok) {
          const failure = z.object({ error: z.string() }).safeParse(data);
          throw new RenewalAttemptError(response.status < 500 && failure.success &&
            failure.data.error === 'invalid_grant'
            ? 'rejected' : response.status >= 400 && response.status < 500 ? 'not_dispatched' : 'uncertain');
        }
        const fresh = RefreshResponse.parse(data);
        saved = { ...original, ...fresh, refresh_token: fresh.refresh_token ?? permitted.refreshToken,
          expiry_date: Date.now() + fresh.expires_in * 1000 };
        return normalized(SavedToken.parse(saved));
      }, async tokens => {
        const latest = SavedToken.safeParse(await credential.read());
        if (!latest.success || !(latest.data.access_token === original.access_token
          && latest.data.refresh_token === original.refresh_token
          || latest.data.access_token === tokens.accessToken && latest.data.refresh_token === tokens.refreshToken)) {
          throw new RenewalAttemptError('uncertain');
        }
        saved = { ...original, ...saved, access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken ?? original.refresh_token, expiry_date: tokens.expiresAt ?? undefined };
        await credential.save(saved);
      }, async () => {
        const legacy = await super.refreshTokenNoCache(refreshToken);
        saved = { ...original, ...legacy.tokens, refresh_token: legacy.tokens.refresh_token ?? refreshToken };
        return normalized(SavedToken.parse(saved));
      });
    const tokens = { ...saved, access_token: result.accessToken, refresh_token: result.refreshToken,
      expiry_date: result.expiresAt ?? undefined };
    // The SDK restores this field after refreshTokenNoCache; keep that restoration on the new rotation.
    if (this.credentials.refresh_token === refreshToken) this.credentials.refresh_token = tokens.refresh_token;
    return { tokens, res: null };
  }
}
