import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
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
/** Process-local comparison only; never send credential material to the coordinator. */
export const renewalGrantKey = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export type RenewalPermit = z.infer<typeof Permit>;
export type RenewalOutcome = z.infer<typeof Outcome>;

/** A configured but unavailable coordinator always waits; it never grants a local refresh. */
export function createConnectorRenewalClient(statePath: string, logPrefix: string) {
  const post = async (getBody: () => unknown): Promise<unknown> => {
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
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify(getBody()),
    });
    if (!response.ok) throw new Error('Renewal coordinator unavailable');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Coordinator reply refused');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65536) {
          await reader.cancel();
          throw new Error('Coordinator reply refused');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return z.object({ success: z.literal(true), result: z.unknown() })
      .parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).result;
  };
  return {
    async beforeRefresh(grant: { identity: Identity; tokens: RenewalAdoptionTokens; opId: string }, rejectedAccessToken?: string) {
      try {
        const reply = BeforeRefresh.parse(await post(() => ({ op: 'beforeRefresh', grant, rejectedAccessToken })));
        const permit = reply.kind === 'permit' ? reply.permit : reply.kind === 'wait' ? reply.publication : undefined;
        if (permit && permit.opId !== grant.opId) throw new Error('Coordinator operation mismatch');
        return reply;
      }
      catch {
        console.error(`${logPrefix} Renewal coordinator admission unavailable; waiting.`);
        return { kind: 'wait' as const };
      }
    },
    async publishRefresh(identity: Identity, permit: RenewalPermit, outcome: RenewalOutcome | (() => RenewalOutcome)) {
      try {
        return z.enum(['published', 'wait', 'needs_re_sign_in', 'conflict', 'invalid']).parse(await post(() => ({
          op: 'publishRefresh', identity, publication: { ...permit, outcome: typeof outcome === 'function' ? outcome() : outcome },
        })));
      } catch {
        console.error(`${logPrefix} Renewal coordinator publication unavailable; waiting.`);
        return 'wait' as const;
      }
    },
  };
}

export type RenewalAdoptionTokens = z.infer<typeof AdoptionTokens>;
export type RenewalTokens = z.infer<typeof Tokens>;
const GrantFailure = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('timeout') }),
  z.object({ kind: z.literal('http'), status: z.number().int().min(100).max(599),
    code: z.enum(['invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client',
      'unsupported_grant_type', 'invalid_scope']).optional().catch(undefined) }),
]);
type GrantFailure = z.infer<typeof GrantFailure>;
export class RenewalWaitError extends Error {
  readonly code = 'TEMPORARY_AUTH_ERROR';
  constructor(readonly failure?: GrantFailure, options?: ErrorOptions) {
    super('Sign-in renewal is temporarily unavailable. Please try again.', options);
  }
}
export class RenewalSaveError extends Error {
  constructor() { super('Renewed sign-in could not be saved. Please try again.'); }
}
export class RenewalRejectedError extends Error {
  constructor(readonly failure?: GrantFailure, options?: ErrorOptions) {
    super('invalid_grant: sign-in renewal rejected', options);
  }
}
class RejectedAccessTokenResult extends RenewalRejectedError {
  #accessToken: string;
  #saved?: RenewalTokens;

  constructor(readonly rejectedDuringAttempt: boolean, accessToken: string, saved?: RenewalTokens) {
    super();
    this.#accessToken = accessToken;
    this.#saved = saved;
  }

  get accessToken() { return this.#accessToken; }
  get saved() { return this.#saved; }
}
export const rejectedRefreshGrant = { ok: false, failure: { kind: 'http', status: 400, code: 'invalid_grant' } } as const;

export class RenewalAttemptError extends Error {
  constructor(readonly outcome: 'rejected' | 'uncertain' | 'not_dispatched', readonly failure?: GrantFailure) {
    super('Provider renewal failed');
  }
}
type RefreshOptions = { grantKey?: string; rejectedAccessToken?: string; getRejectedAccessToken?: () => string | undefined };
const hostSignIns = new WeakSet<RenewalTokens>();

type AssertUsable = () => void;
type Save = (tokens: RenewalTokens, input: RenewalAdoptionTokens, assertUsable: AssertUsable) =>
  Promise<void | { superseded?: boolean }>;
type RejectionFlight = {
  rejected: Set<string>;
  getters: Set<() => string | undefined>;
  promise: Promise<RenewalTokens>;
};

function readRejections(flight: RejectionFlight): Set<string> {
  for (const get of flight.getters) {
    const token = get();
    if (token !== undefined) flight.rejected.add(token);
  }
  return flight.rejected;
}

type Operation = { opId: string; baseline: RenewalAdoptionTokens; publication?: { permit: RenewalPermit; outcome: RenewalOutcome; input: RenewalAdoptionTokens } };

/** One admission per provider attempt; receipts survive lost acknowledgements in this process. */
export class ConnectorRenewal {
  private readonly client;
  private readonly operations = new Map<string, Operation>();
  private readonly localOutcomes = new Map<string, { baseline: RenewalAdoptionTokens; outcome: RenewalOutcome; grantKey?: string; failure?: GrantFailure }>();
  private readonly flights = new Map<string, RejectionFlight>();
  constructor(statePath: string | undefined, private readonly logPrefix: string) {
    this.client = statePath ? createConnectorRenewalClient(statePath, logPrefix) : undefined;
  }

  hasPendingSave(identity: Identity): boolean {
    const key = identityKey(identity);
    return this.operations.get(key)?.publication?.outcome.kind === 'success'
      || this.localOutcomes.get(key)?.outcome.kind === 'success';
  }

  refresh(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save,
    legacy?: (tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>, options?: RefreshOptions): Promise<RenewalTokens> {
    const key = identityKey(identity);
    const existing = this.flights.get(key);
    const rejected = existing?.rejected ?? new Set<string>();
    const getters = existing?.getters ?? new Set<() => string | undefined>();
    if (options?.rejectedAccessToken !== undefined) rejected.add(options.rejectedAccessToken);
    if (options?.getRejectedAccessToken) {
      const current = options.getRejectedAccessToken();
      if (current !== undefined) rejected.add(current);
      getters.add(options.getRejectedAccessToken);
    }
    if (existing) return existing.promise;

    const attempt = async (previous?: RejectedAccessTokenResult) => {
      const initialRejections = new Set(readRejections(flight));
      const saved = previous?.saved;
      const input = saved ? { accessToken: saved.accessToken, refreshToken: saved.refreshToken, expiresAt: saved.expiresAt } : tokens;
      const namedRejection = previous?.accessToken ?? (input.accessToken && initialRejections.has(input.accessToken)
        ? input.accessToken : [...initialRejections].at(-1));
      const rejectedResult = (accessToken: string, saved?: RenewalTokens) => readRejections(flight).has(accessToken)
        ? new RejectedAccessTokenResult(!initialRejections.has(accessToken), accessToken, saved) : undefined;
      const result = await this.perform(identity, input, refresh, save, legacy,
        options?.grantKey, namedRejection, rejectedResult, saved !== undefined && hostSignIns.has(saved));
      const rejection = rejectedResult(result.accessToken);
      if (rejection) throw rejection;
      this.flights.delete(key);
      return result;
    };
    const run = async () => {
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof RejectedAccessTokenResult) || !error.rejectedDuringAttempt) throw error;
        return attempt(error);
      }
    };
    const flight: RejectionFlight = {
      rejected, getters,
      promise: Promise.resolve().then(run).finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      }),
    };
    this.flights.set(key, flight);
    return flight.promise;
  }

  private async perform(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save, legacy: ((tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>) | undefined,
    grantKey: string | undefined, rejectedAccessToken: string | undefined,
    rejectedResult: (accessToken: string, saved?: RenewalTokens) => RejectedAccessTokenResult | undefined,
    hostSignIn: boolean): Promise<RenewalTokens> {
    const key = identityKey(identity);
    const inputRefreshToken = tokens.refreshToken;
    const saveUsable = (result: RenewalTokens, input: RenewalAdoptionTokens) => {
      const assertUsable = () => {
        const rejection = rejectedResult(result.accessToken);
        if (rejection) throw rejection;
      };
      assertUsable();
      return save(result, input, assertUsable);
    };
    const sameCredential = (other: RenewalAdoptionTokens) => (tokens.accessToken === undefined || tokens.accessToken === other.accessToken)
      && tokens.refreshToken === other.refreshToken;
    const saveFailure = (error: unknown) => {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      console.error(`${this.logPrefix} Renewed sign-in save failed.`, {
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : undefined,
      });
      return new RenewalSaveError();
    };
    const saveLocal = async (result: RenewalTokens, input: RenewalAdoptionTokens) => {
      try { await saveUsable(result, input); }
      catch (error) {
        const rejection = rejectedResult(result.accessToken);
        if (rejection) {
          this.localOutcomes.delete(key);
          throw rejection;
        }
        if (error instanceof RenewalAttemptError) {
          this.localOutcomes.delete(key);
          if (error.outcome === 'rejected') throw error;
          throw new RenewalWaitError();
        }
        throw saveFailure(error);
      }
      this.localOutcomes.delete(key);
      if (hostSignIn) hostSignIns.add(result);
      const rejection = rejectedResult(result.accessToken, result);
      if (rejection) throw rejection;
      return result;
    };
    const pending = this.localOutcomes.get(key);
    if (pending?.outcome.kind === 'success' && !this.operations.get(key)?.publication) {
      if (!rejectedResult(pending.outcome.tokens.accessToken)
        && (sameCredential(pending.baseline) || sameCredential(pending.outcome.tokens))) {
        const retained = await saveLocal(pending.outcome.tokens, pending.baseline);
        if (retained.expiresAt == null || retained.expiresAt > Date.now()) return retained;
        tokens = retained;
      }
      this.localOutcomes.delete(key);
    }
    const runLocal = async () => {
      const rejected = this.localOutcomes.get(key);
      if (rejected?.outcome.kind === 'rejected' && rejected.grantKey === grantKey && sameCredential(rejected.baseline)) throw new RenewalRejectedError(rejected.failure);
      this.localOutcomes.delete(key);
      let result: RenewalTokens;
      try { result = Tokens.parse(legacy ? await legacy(tokens) : await refresh(tokens, () => {})); }
      catch (error) {
        if (error instanceof RenewalRejectedError || error instanceof RenewalAttemptError && error.outcome === 'rejected') {
          this.localOutcomes.set(key, { baseline: tokens, outcome: { kind: 'rejected' }, grantKey, failure: error.failure });
        }
        throw error;
      }
      this.localOutcomes.set(key, { baseline: tokens, outcome: { kind: 'success', tokens: result } });
      return saveLocal(result, tokens);
    };
    if (!this.client) return runLocal();
    const client = this.client;
    const usable = (): RenewalTokens => {
      if (!tokens.accessToken) throw new RenewalWaitError();
      const rejection = rejectedResult(tokens.accessToken);
      if (rejection) {
        if (rejection.rejectedDuringAttempt) throw rejection;
        throw new RenewalWaitError();
      }
      if (tokens.expiresAt != null && tokens.expiresAt <= Date.now()) throw new RenewalWaitError();
      const result = Tokens.parse(tokens);
      if (hostSignIn) hostSignIns.add(result);
      return result;
    };
    const publish = async (operation: Operation, attempt?: RenewalAttemptError, retained = false) => {
      const publication = operation.publication!;
      const refreshed = publication.outcome.kind === 'success' ? publication.outcome.tokens : undefined;
      let superseded = false;
      let supersededSave = false;
      let saved: RenewalTokens | undefined;
      const checkPublication = () => {
        const rejection = refreshed && rejectedResult(refreshed.accessToken, saved);
        if (rejection) publication.outcome = { kind: 'uncertain' };
        return rejection;
      };
      if (refreshed) {
        try {
          const result = await saveUsable(refreshed, publication.input);
          if (result?.superseded) {
            publication.outcome = { kind: 'uncertain' };
            supersededSave = true;
          } else {
            saved = refreshed;
            if (publication.input.refreshToken !== inputRefreshToken) hostSignIn = true;
            if (hostSignIn) hostSignIns.add(refreshed);
          }
          tokens = refreshed;
        } catch (error) {
          if (error instanceof RenewalAttemptError) {
            publication.outcome = { kind: 'uncertain' };
            superseded = true;
          } else if (!checkPublication()) {
            // Keep the permit and renewed tokens together until storage acknowledges the save.
            throw saveFailure(error);
          }
        }
      }
      let sentSuccess = false;
      let result = await client.publishRefresh(identity, publication.permit, () => {
        checkPublication();
        sentSuccess = publication.outcome.kind === 'success';
        return publication.outcome;
      });
      const rejection = checkPublication();
      if (sentSuccess && rejection) {
        result = await client.publishRefresh(identity, publication.permit, publication.outcome);
      }
      if (result !== 'wait' || rejection) this.operations.delete(key);
      if (rejection) {
        if (!retained || rejection.rejectedDuringAttempt) throw rejection;
        // A rejected retained success is a receipt to settle, not a new rejected grant.
        // Start admission with a new operation even if the old receipt remains unacknowledged.
        return 'continue' as const;
      }
      if (supersededSave) return result;
      if (superseded) throw new RenewalWaitError();
      if (result === 'needs_re_sign_in') {
        const rejection = attempt?.outcome === 'rejected' ? attempt : undefined;
        throw new RenewalRejectedError(rejection?.failure, { cause: rejection });
      }
      if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
      return result;
    };
    let operation = this.operations.get(key);
    if (operation?.publication) {
      if (!sameCredential(operation.baseline) && (operation.publication.outcome.kind !== 'success'
        || !sameCredential(operation.publication.outcome.tokens))) {
        // A replacement sign-in must never inherit an old pending success.
        operation.publication.outcome = { kind: 'uncertain' };
      }
      const outcome = operation.publication.outcome;
      const result = await publish(operation, undefined, true);
      if (outcome.kind === 'rejected') throw new RenewalRejectedError();
      if (result !== 'continue' && (result === 'wait' || outcome.kind === 'success' && tokens.accessToken
        && !rejectedResult(tokens.accessToken))) return usable();
      operation = undefined;
    }
    if (!operation) {
      operation = { opId: randomUUID(), baseline: tokens };
      this.operations.set(key, operation);
    }
    const admission = await client.beforeRefresh({ identity, tokens, opId: operation.opId }, rejectedAccessToken);
    if (admission.kind === 'wait') {
      if (admission.publication) {
        const { outcome, ...permit } = admission.publication;
        operation.publication = { permit, outcome, input: operation.baseline };
      }
      return usable();
    }
    if (admission.kind !== 'permit') this.operations.delete(key);
    if (admission.kind === 'needs_re_sign_in') throw new RenewalRejectedError();
    if (admission.kind === 'current') {
      const current = { ...admission.tokens, refreshToken: admission.tokens.refreshToken ?? tokens.refreshToken };
      try { await saveUsable(current, tokens); } catch (error) {
        const rejection = rejectedResult(current.accessToken);
        if (rejection) throw rejection;
        if (error instanceof RenewalAttemptError) throw new RenewalWaitError();
        throw saveFailure(error);
      }
      hostSignIns.add(current);
      const rejection = rejectedResult(current.accessToken, current);
      if (rejection) throw rejection;
      return current;
    }
    if (admission.kind === 'legacy') {
      return runLocal();
    }
    const grantInput = { ...tokens, ...admission.tokens };
    let outcome: RenewalOutcome = { kind: 'not_dispatched' };
    try {
      if (!admission.tokens.refreshToken) throw new RenewalWaitError();
      const result = Tokens.parse(await refresh(grantInput, () => { outcome = { kind: 'uncertain' }; }));
      outcome = { kind: 'success', tokens: result };
    } catch (error) {
      const attempt = error instanceof RenewalAttemptError ? error : undefined;
      if (attempt) outcome = { kind: attempt.outcome };
      operation.publication = { permit: admission.permit, outcome, input: grantInput };
      await publish(operation, attempt);
      if (outcome.kind === 'rejected') throw new RenewalRejectedError(attempt?.failure, { cause: attempt });
      throw new RenewalWaitError(attempt?.failure, { cause: attempt });
    }
    operation.publication = { permit: admission.permit, outcome, input: grantInput };
    await publish(operation);
    return usable();
  }
}

/** Only a definite token-endpoint rejection invalidates the grant. */
export function renewalFailureOutcome(failure: { kind: string; status?: number; code?: string }):
  'rejected' | 'not_dispatched' | 'uncertain' {
  if (failure.status === 408 || failure.status === 429 || (failure.status ?? 0) >= 500) return 'uncertain';
  if (failure.kind === 'http' && failure.status !== undefined && failure.status >= 400 && failure.status < 500) {
    if ((failure.status === 400 || failure.status === 401) && failure.code === 'invalid_grant') return 'rejected';
    if (failure.status !== 408) return 'not_dispatched';
  }
  return failure.kind === 'host' ? 'not_dispatched' : 'uncertain';
}

type ProviderFailure = { kind: string; status?: number; code?: string };
class GrantAttemptError<Failure extends ProviderFailure> extends RenewalAttemptError {
  constructor(readonly providerFailure: Failure) {
    const classified = GrantFailure.safeParse(providerFailure);
    super(renewalFailureOutcome(providerFailure), classified.success ? classified.data : undefined);
  }
}

/** Env grants begin with only a refresh token; their host save must be acknowledged. */
export async function coordinateRefreshGrant<Failure extends ProviderFailure>(renewal: ConnectorRenewal, identity: Identity,
  refreshToken: string,
  request: (refreshToken: string, dispatched: () => void) => Promise<
    { ok: true; token: { access_token: string; refresh_token?: string; expires_in: number; token_type?: string } }
    | { ok: false; failure: Failure }>,
  save: (refreshToken: string, spentRefreshToken: string, assertUsable: AssertUsable) => Promise<{ success: boolean; superseded?: boolean }>,
  defaultLifetimeSeconds = 3600, options?: RefreshOptions) {
  let tokens: RenewalTokens;
  try {
    tokens = await renewal.refresh(identity, { refreshToken }, async (input, dispatched) => {
      const result = await request(input.refreshToken!, dispatched);
      if (!result.ok) throw new GrantAttemptError(result.failure);
      return { accessToken: result.token.access_token, tokenType: result.token.token_type ?? 'Bearer',
        refreshToken: result.token.refresh_token ?? input.refreshToken,
        expiresAt: Date.now() + result.token.expires_in * 1000 };
    }, async (tokens, input, assertUsable) => {
      if (!tokens.refreshToken) throw new Error('Renewed sign-in could not be saved');
      const saved = await save(tokens.refreshToken, input.refreshToken!, assertUsable);
      if (saved.superseded) {
        console.error('Renewed sign-in was replaced by a newer sign-in; nothing was saved.');
        return { superseded: true };
      }
      if (!saved.success) {
        throw new Error('Renewed sign-in could not be saved');
      }
    }, undefined, options);
  } catch (error) {
    // The full provider failure stays process-local on the shared flight's error.
    const attempt = error instanceof GrantAttemptError ? error : error instanceof Error ? error.cause : undefined;
    if (attempt instanceof GrantAttemptError) {
      // Each renewal identity uses one connector's request and failure type.
      return { ok: false as const, failure: (attempt as GrantAttemptError<Failure>).providerFailure };
    }
    // Host-only decisions have no provider response, so use fixed safe equivalents.
    if ((error instanceof RenewalAttemptError || error instanceof RenewalRejectedError || error instanceof RenewalWaitError) && error.failure) {
      return { ok: false as const, failure: error.failure };
    }
    if (error instanceof RenewalRejectedError || error instanceof RenewalAttemptError && error.outcome === 'rejected') {
      return rejectedRefreshGrant;
    }
    // No temporary-unavailability kind exists; reuse timeout retry wording to keep connector formatters unchanged.
    if (error instanceof RenewalWaitError) return { ok: false as const, failure: { kind: 'timeout' as const } };
    throw error;
  }
  const ownLifetime = tokens.expires_in ?? tokens.expiresIn;
  const lifetime = typeof ownLifetime === 'number' && Number.isFinite(ownLifetime) && ownLifetime > 0
    ? ownLifetime : defaultLifetimeSeconds;
  return { ok: true as const, adoptedHostSignIn: hostSignIns.has(tokens), token: { access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
    token_type: typeof tokens.tokenType === 'string' ? tokens.tokenType : 'Bearer',
    expires_in: tokens.expiresAt == null ? lifetime : Math.max(1, (tokens.expiresAt - Date.now()) / 1000) } };
}
