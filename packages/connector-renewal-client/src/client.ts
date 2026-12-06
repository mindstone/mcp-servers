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
  const post = async (getBody: () => string): Promise<unknown> => {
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
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: getBody(),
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
        const reply = BeforeRefresh.parse(await post(() => JSON.stringify({ op: 'beforeRefresh', grant, rejectedAccessToken })));
        const permit = reply.kind === 'permit' ? reply.permit : reply.kind === 'wait' ? reply.publication : undefined;
        if (permit && permit.opId !== grant.opId) throw new Error('Coordinator operation mismatch');
        return reply;
      }
      catch {
        console.error(`${logPrefix} Renewal coordinator admission unavailable; waiting.`);
        return { kind: 'wait' as const };
      }
    },
    async publishRefresh(getBody: () => string) {
      try {
        return z.enum(['published', 'wait', 'needs_re_sign_in', 'conflict', 'invalid']).parse(await post(getBody));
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
export const refusedAccessToken = { ok: false, failure: { kind: 'retry' } } as const;
export const rejectedRefreshGrant = { ok: false, failure: { kind: 'http', status: 400, code: 'invalid_grant' } } as const;

export class RenewalAttemptError extends Error {
  constructor(readonly outcome: 'rejected' | 'uncertain' | 'not_dispatched', readonly failure?: GrantFailure) {
    super('Provider renewal failed');
  }
}
type RefreshOptions = { grantKey?: string | ((refreshToken: string) => string); rejectedAccessToken?: string; getRejectedAccessToken?: () => string | undefined };
const hostSignIns = new WeakSet<RenewalTokens>();

type ExpiryForSave = () => RenewalTokens['expiresAt'];
// File-backed connectors choose expiry after their last asynchronous save preparation.
type Save = (tokens: RenewalTokens, input: RenewalAdoptionTokens, expiryForSave: ExpiryForSave) =>
  Promise<void | { superseded?: boolean }>;
type SavedRenewal = { tokens: RenewalTokens; superseded?: boolean; adopted?: boolean };
type Rotation = SavedRenewal & {
  baseline: RenewalAdoptionTokens;
  input: RenewalAdoptionTokens;
  saved?: boolean;
};
type FailedOutcome = Exclude<RenewalOutcome, { kind: 'success' }>;
type Report = {
  permit: RenewalPermit;
  result: { rotation: Rotation } | { outcome: FailedOutcome };
  bytes?: string;
};
type Settled = { value: SavedRenewal } | { error: unknown };
type SignIn = {
  rejected: Map<string, number>;
  lastRejected?: string;
  rejectionSources: Set<() => string | undefined>;
  spent: Map<string, 'rotated' | RenewalRejectedError>;
  flight?: Promise<RenewalTokens>;
  latest?: Settled;
  rotation?: Rotation;
  admissionId?: string;
  report?: Report;
};

function rememberRejection(signIn: SignIn, token: string) {
  if (!signIn.rejected.has(token)) signIn.rejected.set(token, signIn.rejected.size);
  signIn.lastRejected = token;
}

function readRejections(signIn: SignIn) {
  for (const get of signIn.rejectionSources) {
    const token = get();
    if (token !== undefined) rememberRejection(signIn, token);
  }
  return signIn.rejected;
}

function isExpired(tokens: RenewalAdoptionTokens) {
  return tokens.expiresAt != null && tokens.expiresAt <= Date.now();
}

function sameSignIn(a: RenewalAdoptionTokens, b: RenewalAdoptionTokens) {
  if (a.refreshToken !== undefined || b.refreshToken !== undefined) return a.refreshToken === b.refreshToken;
  return a.accessToken === b.accessToken;
}

/** One record per identity, including receipts whose acknowledgements were lost. */
export class ConnectorRenewal {
  private readonly client;
  private readonly signIns = new Map<string, SignIn>();
  constructor(statePath: string | undefined, private readonly logPrefix: string) {
    this.client = statePath ? createConnectorRenewalClient(statePath, logPrefix) : undefined;
  }

  hasPendingSave(identity: Identity): boolean {
    const signIn = this.signIns.get(identityKey(identity));
    return !!(signIn?.report && 'rotation' in signIn.report.result
      || signIn?.rotation && !signIn.rotation.saved && !signIn.rotation.superseded);
  }

  refresh(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save,
    legacy?: (tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>, options?: RefreshOptions): Promise<RenewalTokens> {
    const key = identityKey(identity);
    let signIn = this.signIns.get(key);
    if (!signIn) {
      signIn = { rejected: new Map(), rejectionSources: new Set(), spent: new Map() };
      this.signIns.set(key, signIn);
    }
    if (options?.rejectedAccessToken !== undefined) rememberRejection(signIn, options.rejectedAccessToken);
    if (options?.getRejectedAccessToken) signIn.rejectionSources.add(options.getRejectedAccessToken);
    readRejections(signIn);
    if (signIn.flight) return signIn.flight;

    const record = signIn;
    const run = async () => {
      const known = readRejections(record).size;
      const first = await this.perform(record, identity, tokens, refresh, save, legacy, options?.grantKey);
      const refusal = readRejections(record).get(first.tokens.accessToken);
      if (first.superseded || record.report || refusal === undefined || refusal < known) return first;
      first.tokens.expiresAt = 0;
      return this.perform(record, identity, first.tokens, refresh, save, legacy, options?.grantKey, first.adopted);
    };
    return record.flight = new Promise((resolve, reject) => {
      const finish = (settled: Settled, complete: () => void) => {
        record.latest = settled;
        record.rejectionSources.clear();
        // Resolve or reject the callers' promise and remove it in this same turn.
        complete();
        record.flight = undefined;
      };
      const fail = (error: unknown) => finish({ error }, () => reject(error));
      void Promise.resolve().then(run).then(value => {
        try {
          if (readRejections(record).has(value.tokens.accessToken)) {
            value.tokens.expiresAt = 0;
            throw new RenewalWaitError();
          }
          if (isExpired(value.tokens)) throw new RenewalWaitError();
          const result = structuredClone(value.tokens);
          if (value.adopted) hostSignIns.add(result);
          finish({ value }, () => resolve(result));
        } catch (error) {
          fail(error);
        }
      }, fail);
    });
  }

  private async perform(record: SignIn, identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save, legacy: ((tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>) | undefined,
    grantKey: RefreshOptions['grantKey'], adopted = false): Promise<SavedRenewal> {
    const expire = (result: RenewalTokens) => {
      if (readRejections(record).has(result.accessToken)) result.expiresAt = 0;
      return result.expiresAt;
    };
    const grantKeyFor = (token: string) => (typeof grantKey === 'function' ? grantKey(token) : grantKey)
      ?? renewalGrantKey(token);
    const spent = (token?: string) => token === undefined ? undefined
      : record.spent.get(renewalGrantKey(token)) ?? record.spent.get(grantKeyFor(token));
    const replaySpent = (used: NonNullable<ReturnType<typeof spent>>): SavedRenewal => {
      if (used !== 'rotated') throw used;
      if (record.latest && 'value' in record.latest) return record.latest.value;
      if (record.latest && 'error' in record.latest) throw record.latest.error;
      throw new RenewalWaitError();
    };
    const saveTokens = async (result: SavedRenewal, input: RenewalAdoptionTokens) => {
      expire(result.tokens);
      try {
        const saved = await save(result.tokens, input, () => expire(result.tokens));
        result.superseded = saved?.superseded === true;
      } catch (error) {
        if (error instanceof RenewalAttemptError) throw error;
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        console.error(`${this.logPrefix} Renewed sign-in save failed.`, {
          errorName: error instanceof Error ? error.name : typeof error,
          errorCode: typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : undefined,
        });
        throw new RenewalSaveError();
      }
    };
    const attemptGrant = async (input: RenewalAdoptionTokens, request: () => Promise<RenewalTokens>, hostAdoption: boolean) => {
      let result: RenewalTokens;
      try {
        result = Tokens.parse(await request());
      } catch (error) {
        if (input.refreshToken !== undefined && (error instanceof RenewalRejectedError
          || error instanceof RenewalAttemptError && error.outcome === 'rejected')) {
          record.spent.set(grantKeyFor(input.refreshToken), new RenewalRejectedError(error.failure, { cause: error }));
        }
        throw error;
      }
      if (input.refreshToken !== undefined && result.refreshToken !== undefined && result.refreshToken !== input.refreshToken) {
        record.spent.set(renewalGrantKey(input.refreshToken), 'rotated');
      }
      const rotation = { tokens: result, input, baseline: tokens, adopted: hostAdoption };
      record.rotation = rotation;
      return rotation;
    };
    const saveRotation = async (rotation: Rotation) => {
      try {
        await saveTokens(rotation, rotation.input);
        rotation.saved = !rotation.superseded;
      } catch (error) {
        if (error instanceof RenewalAttemptError) record.rotation = undefined;
        throw error;
      }
    };
    const runLocal = async () => {
      const used = spent(tokens.refreshToken);
      if (used) return replaySpent(used);
      const rotation = await attemptGrant(tokens, () => legacy ? legacy(tokens) : refresh(tokens, () => {}), adopted);
      try { await saveRotation(rotation); }
      catch (error) {
        if (error instanceof RenewalAttemptError && error.outcome !== 'rejected') throw new RenewalWaitError();
        throw error;
      }
      return rotation;
    };

    const client = this.client;
    const publish = async (report: Report) => {
      const result = await client!.publishRefresh(() => {
        if (report.bytes !== undefined) return report.bytes;
        const kept = report.result;
        if ('rotation' in kept) expire(kept.rotation.tokens);
        const outcome = 'rotation' in kept ? { kind: 'success', tokens: kept.rotation.tokens } : kept.outcome;
        return report.bytes = JSON.stringify({ op: 'publishRefresh', identity, publication: { ...report.permit, outcome } });
      });
      if (result !== 'wait') record.report = undefined;
      return result;
    };
    const publishRotation = async (report: Report, rotation: Rotation) => {
      if (!rotation.saved) {
        try { await saveRotation(rotation); }
        catch (error) {
          if (!(error instanceof RenewalAttemptError)) throw error;
          report.result = { outcome: { kind: 'uncertain' } };
          await publish(report);
          throw new RenewalWaitError();
        }
      }
      if (rotation.superseded) report.result = { outcome: { kind: 'uncertain' } };
      const result = await publish(report);
      if (!rotation.superseded) {
        if (result === 'needs_re_sign_in') throw new RenewalRejectedError();
        if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
      }
      return result;
    };
    const usableInput = () => {
      if (!tokens.accessToken) throw new RenewalWaitError();
      return { tokens: Tokens.parse(tokens), adopted };
    };
    const belongsTo = (rotation: Rotation) => sameSignIn(tokens, rotation.baseline)
      || sameSignIn(tokens, rotation.input) || sameSignIn(tokens, rotation.tokens);
    let report = record.report;
    if (report) {
      if ('rotation' in report.result) {
        const rotation = report.result.rotation;
        if (belongsTo(rotation)) {
          const result = await publishRotation(report, rotation);
          expire(rotation.tokens);
          if (result === 'wait' || rotation.superseded || !isExpired(rotation.tokens)) return rotation;
          tokens = rotation.tokens;
          adopted ||= !!rotation.adopted;
        } else {
          // A saved replacement cannot acknowledge the old success. The host can
          // still take over its reservation if it has not already moved on.
          record.report = undefined;
          record.rotation = undefined;
          if (!report.bytes) {
            report.result = { outcome: { kind: 'uncertain' } };
            await publish(report);
          }
        }
      } else {
        const { outcome } = report.result;
        const result = await publish(report);
        if (outcome.kind === 'rejected' || result === 'needs_re_sign_in') throw new RenewalRejectedError();
        if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
        if (result === 'wait') return usableInput();
      }
    } else if (record.rotation && !record.rotation.saved && !record.rotation.superseded) {
      const rotation = record.rotation;
      if (belongsTo(rotation)) {
        await saveRotation(rotation);
        expire(rotation.tokens);
        if (rotation.superseded || !isExpired(rotation.tokens)) return rotation;
        tokens = rotation.tokens;
        adopted ||= !!rotation.adopted;
      } else {
        record.rotation = undefined;
      }
    }

    if (!client) return runLocal();
    // A definitive refusal still allows the host to supply a replacement sign-in.
    const used = spent(tokens.refreshToken);
    if (used === 'rotated') return replaySpent(used);
    const rejected = readRejections(record);
    const namedRejection = tokens.accessToken && rejected.has(tokens.accessToken)
      ? tokens.accessToken : record.lastRejected;
    const opId = record.admissionId ??= randomUUID();
    const admission = await client.beforeRefresh({ identity, tokens, opId }, namedRejection);
    if (admission.kind === 'wait') {
      if (admission.publication) {
        const { outcome, ...permit } = admission.publication;
        record.admissionId = undefined;
        if (outcome.kind !== 'success') record.report = { permit, result: { outcome } };
      }
      if (used) throw used;
      return usableInput();
    }
    record.admissionId = undefined;
    if (admission.kind === 'needs_re_sign_in') throw new RenewalRejectedError(used?.failure, { cause: used });
    if (admission.kind === 'current') {
      const current = { ...admission.tokens, refreshToken: admission.tokens.refreshToken ?? tokens.refreshToken };
      const rotation = record.rotation;
      // The host may still be serving the pre-renewal head after our save.
      if (rotation?.saved && belongsTo(rotation) && (
        spent(current.refreshToken) === 'rotated'
        || current.accessToken === rotation.input.accessToken && current.accessToken !== rotation.tokens.accessToken
          && sameSignIn(current, rotation.input)
      )) return rotation;
      const result = { tokens: current, adopted: true };
      try { await saveTokens(result, tokens); }
      catch (error) {
        if (error instanceof RenewalAttemptError) throw new RenewalWaitError();
        throw error;
      }
      return result;
    }
    if (admission.kind === 'legacy') return runLocal();

    const grantInput = { ...tokens, ...admission.tokens };
    const permittedUsed = spent(grantInput.refreshToken);
    if (!admission.tokens.refreshToken || permittedUsed) {
      record.report = { permit: admission.permit, result: { outcome: { kind: 'not_dispatched' } } };
      await publish(record.report);
      if (permittedUsed) return replaySpent(permittedUsed);
      throw new RenewalWaitError();
    }

    let outcome: FailedOutcome = { kind: 'not_dispatched' };
    let rotation: Rotation;
    try {
      rotation = await attemptGrant(grantInput, () => refresh(grantInput, () => { outcome = { kind: 'uncertain' }; }),
        adopted || grantInput.refreshToken !== tokens.refreshToken);
    } catch (error) {
      const attempt = error instanceof RenewalAttemptError ? error : undefined;
      if (attempt) outcome = { kind: attempt.outcome };
      record.report = { permit: admission.permit, result: { outcome } };
      const result = await publish(record.report);
      if (result === 'needs_re_sign_in' && outcome.kind !== 'rejected') throw new RenewalRejectedError();
      if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
      if (outcome.kind === 'rejected') {
        throw new RenewalRejectedError(attempt?.failure, { cause: attempt });
      }
      throw new RenewalWaitError(attempt?.failure, { cause: attempt });
    }
    report = record.report = { permit: admission.permit, result: { rotation } };
    await publishRotation(report, rotation);
    return rotation;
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
  save: (refreshToken: string, spentRefreshToken: string) => Promise<{ success: boolean; superseded?: boolean }>,
  defaultLifetimeSeconds = 3600, options?: RefreshOptions) {
  let tokens: RenewalTokens;
  try {
    tokens = await renewal.refresh(identity, { refreshToken }, async (input, dispatched) => {
      const result = await request(input.refreshToken!, dispatched);
      if (!result.ok) throw new GrantAttemptError(result.failure);
      return { accessToken: result.token.access_token, tokenType: result.token.token_type ?? 'Bearer',
        refreshToken: result.token.refresh_token ?? input.refreshToken,
        expiresAt: Date.now() + result.token.expires_in * 1000 };
    }, async (tokens, input) => {
      if (!tokens.refreshToken) throw new Error('Renewed sign-in could not be saved');
      const saved = await save(tokens.refreshToken, input.refreshToken!);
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
    if (error instanceof RenewalWaitError) return refusedAccessToken;
    throw error;
  }
  const ownLifetime = tokens.expires_in ?? tokens.expiresIn;
  const lifetime = typeof ownLifetime === 'number' && Number.isFinite(ownLifetime) && ownLifetime > 0
    ? ownLifetime : defaultLifetimeSeconds;
  return { ok: true as const, adoptedHostSignIn: hostSignIns.has(tokens), token: { access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
    token_type: typeof tokens.tokenType === 'string' ? tokens.tokenType : 'Bearer',
    expires_in: tokens.expiresAt == null ? lifetime : Math.max(1, (tokens.expiresAt - Date.now()) / 1000) } };
}
