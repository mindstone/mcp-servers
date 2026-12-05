import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const Tokens = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().finite().nullable().optional(),
}).catchall(z.unknown());
const AdoptionTokens = Tokens.partial({ accessToken: true })
  .refine(tokens => tokens.accessToken !== undefined || tokens.refreshToken !== undefined);
const Permit = z.object({
  grantId: z.string().min(1), epoch: z.string().min(1),
  revision: z.number().int().nonnegative().safe(), opId: z.string().uuid(),
}).strict();
const Outcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('success'), tokens: Tokens }).strict(),
  z.object({ kind: z.literal('not_dispatched') }).strict(),
  z.object({ kind: z.literal('rejected') }).strict(),
  z.object({ kind: z.literal('uncertain') }).strict(),
]);
const BeforeRefresh = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current'), tokens: Tokens }).strict(),
  z.object({ kind: z.literal('permit'), permit: Permit, tokens: AdoptionTokens }).strict(),
  z.object({ kind: z.literal('wait'), publication: Permit.extend({ outcome: Outcome }).optional() }).strict(),
  z.object({ kind: z.literal('needs_re_sign_in') }).strict(),
  z.object({ kind: z.literal('legacy') }).strict(),
]);
export type Identity = { provider: string; relativePath: string } | { catalogId: string; envKey: string };
const identityKey = (identity: Identity) => JSON.stringify('provider' in identity
  ? ['file', identity.provider, identity.relativePath.replace(/\\/g, '/')] : ['env', identity.catalogId, identity.envKey]);
export type RenewalPermit = z.infer<typeof Permit>;
export type RenewalOutcome = z.infer<typeof Outcome>;

/** A configured but unavailable coordinator always waits; it never grants a local refresh. */
export function createConnectorRenewalClient(statePath: string, logPrefix: string) {
  const post = async (body: unknown): Promise<unknown> => {
    if ((await fs.lstat(statePath)).isSymbolicLink()) throw new Error('Coordinator state refused');
    const file = await fs.open(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let state: { port: number; token: string };
    try {
      const stat = await file.stat();
      const target = await fs.stat(await fs.realpath(statePath));
      if (!stat.isFile() || stat.dev !== target.dev || stat.ino !== target.ino) throw new Error('Coordinator state refused');
      const buffer = Buffer.alloc(65537);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 65536) throw new Error('Coordinator state refused');
      state = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[\x21-\x7e]+$/) })
        .parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    } finally { await file.close(); }
    const response = await globalThis.fetch(`http://127.0.0.1:${state.port}/credentials/renewal`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Renewal coordinator unavailable');
    return z.object({ success: z.literal(true), result: z.unknown() }).parse(await response.json()).result;
  };
  return {
    async beforeRefresh(grant: { identity: Identity; tokens: RenewalAdoptionTokens; opId: string }) {
      try { return BeforeRefresh.parse(await post({ op: 'beforeRefresh', grant })); }
      catch {
        console.error(`${logPrefix} Renewal coordinator admission unavailable; waiting.`);
        return { kind: 'wait' as const };
      }
    },
    async publishRefresh(identity: Identity, permit: RenewalPermit, outcome: RenewalOutcome) {
      try {
        return z.enum(['published', 'wait', 'needs_re_sign_in', 'conflict', 'invalid']).parse(await post({
          op: 'publishRefresh', identity, publication: { ...permit, outcome },
        }));
      } catch {
        console.error(`${logPrefix} Renewal coordinator publication unavailable; waiting.`);
        return 'wait' as const;
      }
    },
  };
}

export type RenewalAdoptionTokens = z.infer<typeof AdoptionTokens>;
export type RenewalTokens = z.infer<typeof Tokens>;
export class RenewalWaitError extends Error {
  readonly code = 'TEMPORARY_AUTH_ERROR';
  constructor() { super('Sign-in renewal is temporarily unavailable. Please try again.'); }
}
export class RenewalRejectedError extends Error {
  constructor() { super('invalid_grant: sign-in renewal rejected'); }
}
export class RenewalAttemptError extends Error {
  constructor(readonly outcome: 'rejected' | 'uncertain' | 'not_dispatched') {
    super('Provider renewal failed');
  }
}
type Operation = { opId: string; baseline: RenewalAdoptionTokens; publication?: { permit: RenewalPermit; outcome: RenewalOutcome } };

/** One admission per provider attempt; receipts survive lost acknowledgements in this process. */
export class ConnectorRenewal {
  private readonly client;
  private readonly operations = new Map<string, Operation>();
  private readonly flights = new Map<string, Promise<RenewalTokens>>();
  constructor(statePath: string | undefined, logPrefix: string) {
    this.client = statePath ? createConnectorRenewalClient(statePath, logPrefix) : undefined;
  }

  refresh(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: (tokens: RenewalTokens) => Promise<void>,
    legacy?: () => Promise<RenewalTokens>): Promise<RenewalTokens> {
    const key = identityKey(identity);
    const existing = this.flights.get(key);
    if (existing) return existing;
    const flight = this.perform(identity, tokens, refresh, save, legacy).finally(() => { this.flights.delete(key); });
    this.flights.set(key, flight);
    return flight;
  }

  private async perform(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: (tokens: RenewalTokens) => Promise<void>,
    legacy?: () => Promise<RenewalTokens>): Promise<RenewalTokens> {
    const key = identityKey(identity);
    if (!this.client) {
      const result = Tokens.parse(legacy ? await legacy() : await refresh(tokens, () => {}));
      await save(result);
      return result;
    }
    const client = this.client;
    const usable = (): RenewalTokens => {
      if (!tokens.accessToken) throw new RenewalWaitError();
      if (tokens.expiresAt != null && tokens.expiresAt <= Date.now()) throw new RenewalWaitError();
      return Tokens.parse(tokens);
    };
    const publish = async (operation: Operation) => {
      const publication = operation.publication!;
      let superseded = false;
      if (publication.outcome.kind === 'success') {
        try {
          await save(publication.outcome.tokens);
          tokens = publication.outcome.tokens;
        } catch (error) {
          if (!(error instanceof RenewalAttemptError)) throw error;
          publication.outcome = { kind: 'uncertain' };
          superseded = true;
        }
      }
      const result = await client.publishRefresh(identity, publication.permit, publication.outcome);
      if (result !== 'wait') this.operations.delete(key);
      if (superseded) throw new RenewalWaitError();
      if (result === 'needs_re_sign_in') throw new RenewalRejectedError();
      if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
      return result;
    };
    let operation = this.operations.get(key);
    if (operation?.publication) {
      const sameCredential = (other: RenewalAdoptionTokens) => (tokens.accessToken === undefined || tokens.accessToken === other.accessToken)
        && tokens.refreshToken === other.refreshToken;
      if (!sameCredential(operation.baseline) && (operation.publication.outcome.kind !== 'success'
        || !sameCredential(operation.publication.outcome.tokens))) {
        // A replacement sign-in must never inherit an old pending success.
        operation.publication.outcome = { kind: 'uncertain' };
      }
      const outcome = operation.publication.outcome;
      const result = await publish(operation);
      if (outcome.kind === 'rejected') throw new RenewalRejectedError();
      if (result === 'wait' || outcome.kind === 'success') return usable();
      operation = undefined;
    }
    if (!operation) {
      operation = { opId: randomUUID(), baseline: tokens };
      this.operations.set(key, operation);
    }
    const admission = await client.beforeRefresh({ identity, tokens, opId: operation.opId });
    if (admission.kind === 'wait') {
      if (admission.publication) {
        const { outcome, ...permit } = admission.publication;
        operation.publication = { permit, outcome };
      }
      return usable();
    }
    if (admission.kind !== 'permit') this.operations.delete(key);
    if (admission.kind === 'needs_re_sign_in') throw new RenewalRejectedError();
    if (admission.kind === 'current') {
      const current = { ...admission.tokens, refreshToken: admission.tokens.refreshToken ?? tokens.refreshToken };
      try { await save(current); } catch (error) {
        if (error instanceof RenewalAttemptError) throw new RenewalWaitError();
        throw error;
      }
      return current;
    }
    if (admission.kind === 'legacy') {
      const result = Tokens.parse(legacy ? await legacy() : await refresh(tokens, () => {}));
      await save(result);
      return result;
    }
    let outcome: RenewalOutcome = { kind: 'not_dispatched' };
    try {
      if (!admission.tokens.refreshToken) throw new RenewalWaitError();
      const result = Tokens.parse(await refresh({ ...tokens, ...admission.tokens }, () => { outcome = { kind: 'uncertain' }; }));
      outcome = { kind: 'success', tokens: result };
    } catch (error) {
      if (error instanceof RenewalAttemptError) outcome = { kind: error.outcome };
      operation.publication = { permit: admission.permit, outcome };
      await publish(operation);
      if (outcome.kind === 'rejected') throw new RenewalRejectedError();
      throw new RenewalWaitError();
    }
    operation.publication = { permit: admission.permit, outcome };
    await publish(operation);
    return usable();
  }
}

/** Only a definite token-endpoint rejection invalidates the grant. */
export function renewalFailureOutcome(failure: { kind: string; status?: number; code?: string }):
  'rejected' | 'not_dispatched' | 'uncertain' {
  if (failure.kind === 'http' && failure.status !== undefined && failure.status >= 400 && failure.status < 500) {
    if (failure.code === 'invalid_grant') return 'rejected';
    if (failure.status !== 408) return 'not_dispatched';
  }
  return failure.kind === 'host' ? 'not_dispatched' : 'uncertain';
}

/** Env grants begin with only a refresh token; their host save must be acknowledged. */
export async function coordinateRefreshGrant(renewal: ConnectorRenewal, identity: Identity,
  refreshToken: string,
  request: (refreshToken: string, dispatched: () => void) => Promise<
    { ok: true; token: { access_token: string; refresh_token?: string; expires_in: number; token_type?: string } }
    | { ok: false; failure: { kind: string; status?: number; code?: string } }>,
  save: (refreshToken: string) => Promise<{ success: boolean }>,
  defaultLifetimeSeconds = 3600) {
  const tokens = await renewal.refresh(identity, { refreshToken }, async (input, dispatched) => {
    const result = await request(input.refreshToken!, dispatched);
    if (!result.ok) throw new RenewalAttemptError(renewalFailureOutcome(result.failure));
    return { accessToken: result.token.access_token, tokenType: result.token.token_type ?? 'Bearer',
      refreshToken: result.token.refresh_token ?? input.refreshToken,
      expiresAt: Date.now() + result.token.expires_in * 1000 };
  }, async tokens => {
    if (!tokens.refreshToken || !(await save(tokens.refreshToken)).success) {
      throw new Error('Renewed sign-in could not be saved');
    }
  });
  const ownLifetime = tokens.expires_in ?? tokens.expiresIn;
  const lifetime = typeof ownLifetime === 'number' && Number.isFinite(ownLifetime) && ownLifetime > 0
    ? ownLifetime : defaultLifetimeSeconds;
  return { ok: true as const, token: { access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
    token_type: typeof tokens.tokenType === 'string' ? tokens.tokenType : 'Bearer',
    expires_in: tokens.expiresAt == null ? lifetime : Math.max(1, (tokens.expiresAt - Date.now()) / 1000) } };
}
