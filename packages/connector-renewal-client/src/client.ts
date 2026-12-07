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
  saveState: 'pending' | 'finished' | 'refused';
};
type FailedOutcome = Exclude<RenewalOutcome, { kind: 'success' }>;
type Report = {
  permit: RenewalPermit;
  input: RenewalAdoptionTokens;
  result: { rotation: Rotation } | { outcome: FailedOutcome; rejection?: RenewalRejectedError };
  bytes?: string;
};
type SignIn = {
  rejected: Map<string, number>;
  lastRejected?: string;
  rejectionSources: Set<() => string | undefined>;
  rejectedGrants: Map<string, { input: RenewalAdoptionTokens; error: RenewalRejectedError }>;
  next: Map<string, SavedRenewal | Rotation>;
  pendingSaves: number;
  flight?: { input: RenewalAdoptionTokens; promise: Promise<RenewalTokens> };
  admissions: Map<string, string>;
  outbox: Set<Report>;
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

const tokenSetKey = (tokens: RenewalAdoptionTokens) => renewalGrantKey(tokens.refreshToken ?? '', tokens.accessToken ?? '');
const pendingSaveKey = (tokens: RenewalAdoptionTokens) => `pending-save:${tokenSetKey(tokens)}`;
function outgoing(record: SignIn, tokens: RenewalAdoptionTokens) {
  return record.next.get(tokenSetKey(tokens))
    ?? (tokens.refreshToken === undefined ? undefined : record.next.get(renewalGrantKey(tokens.refreshToken)));
}

function lineageTip(record: SignIn, tokens: RenewalAdoptionTokens) {
  let tip: SavedRenewal | Rotation | undefined;
  const seen = new Set<SavedRenewal>();
  for (let edge = outgoing(record, tokens); edge && !seen.has(edge); edge = outgoing(record, edge.tokens)) {
    seen.add(edge);
    tip = edge;
  }
  return tip;
}

function inLineage(record: SignIn, a: RenewalAdoptionTokens, b: RenewalAdoptionTokens) {
  return tokenSetKey(lineageTip(record, a)?.tokens ?? a) === tokenSetKey(lineageTip(record, b)?.tokens ?? b);
}

function link(record: SignIn, input: RenewalAdoptionTokens, result: SavedRenewal) {
  const key = tokenSetKey(input);
  if (key === tokenSetKey(result.tokens)) return;
  record.next.set(key, result);
  if (input.refreshToken !== undefined && result.tokens.refreshToken !== undefined && result.tokens.refreshToken !== input.refreshToken) {
    record.next.set(renewalGrantKey(input.refreshToken), result);
  }
}

function pendingSave(result: SavedRenewal): result is Rotation {
  return 'saveState' in result && result.saveState === 'pending';
}

/** One record per identity, including reports whose acknowledgements were lost. */
export class ConnectorRenewal {
  private readonly client;
  private readonly signIns = new Map<string, SignIn>();
  constructor(statePath: string | undefined, private readonly logPrefix: string) {
    this.client = statePath ? createConnectorRenewalClient(statePath, logPrefix) : undefined;
  }

  hasPendingSave(identity: Identity): boolean {
    const record = this.signIns.get(identityKey(identity));
    if (!record) return false;
    for (const report of record.outbox) if ('rotation' in report.result) return true;
    return record.pendingSaves > 0;
  }

  refresh(identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save,
    legacy?: (tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>, options?: RefreshOptions): Promise<RenewalTokens> {
    const key = identityKey(identity);
    let record = this.signIns.get(key);
    if (!record) {
      record = { rejected: new Map(), rejectionSources: new Set(), rejectedGrants: new Map(),
        next: new Map(), pendingSaves: 0, admissions: new Map(), outbox: new Set() };
      this.signIns.set(key, record);
    }
    const running = record.flight;
    if (running && !inLineage(record, tokens, running.input)) {
      const retry = () => this.refresh(identity, tokens, refresh, save, legacy, options);
      return running.promise.then(retry, retry);
    }
    if (options?.rejectedAccessToken !== undefined) rememberRejection(record, options.rejectedAccessToken);
    if (options?.getRejectedAccessToken) record.rejectionSources.add(options.getRejectedAccessToken);
    readRejections(record);
    if (running) return running.promise;

    const signIn = record;
    const run = async () => {
      const known = readRejections(signIn).size;
      const first = await this.perform(signIn, identity, tokens, refresh, save, legacy, options?.grantKey);
      const refusal = readRejections(signIn).get(first.tokens.accessToken);
      if (first.superseded || refusal === undefined || refusal < known
        || [...signIn.outbox].some(report => inLineage(signIn, first.tokens, report.input))) return first;
      first.tokens.expiresAt = 0;
      return this.perform(signIn, identity, first.tokens, refresh, save, legacy, options?.grantKey, first.adopted);
    };
    const promise = new Promise<RenewalTokens>((resolve, reject) => {
      const finish = (complete: () => void) => {
        signIn.rejectionSources.clear();
        // Clear the flight in the same turn as its callers settle.
        complete();
        signIn.flight = undefined;
      };
      const fail = (error: unknown) => finish(() => reject(error));
      void Promise.resolve().then(run).then(value => {
        try {
          if (readRejections(signIn).has(value.tokens.accessToken)) value.tokens.expiresAt = 0;
          if (isExpired(value.tokens)) throw new RenewalWaitError();
          const result = structuredClone(value.tokens);
          if (value.adopted) hostSignIns.add(result);
          finish(() => resolve(result));
        } catch (error) {
          fail(error);
        }
      }, fail);
    });
    signIn.flight = { input: tokens, promise };
    return promise;
  }

  private async perform(record: SignIn, identity: Identity, tokens: RenewalAdoptionTokens,
    refresh: (tokens: RenewalAdoptionTokens, dispatched: () => void) => Promise<RenewalTokens>,
    save: Save, legacy: ((tokens: RenewalAdoptionTokens) => Promise<RenewalTokens>) | undefined,
    grantKey: RefreshOptions['grantKey'], adopted = false): Promise<SavedRenewal> {
    const usable = (input: RenewalAdoptionTokens): input is RenewalTokens =>
      input.accessToken !== undefined && !readRejections(record).has(input.accessToken) && !isExpired(input);
    const expire = (result: RenewalTokens) => {
      if (readRejections(record).has(result.accessToken)) result.expiresAt = 0;
      return result.expiresAt;
    };
    const grantKeyFor = (token: string) => typeof grantKey === 'function' ? grantKey(token)
      : grantKey === undefined ? renewalGrantKey(token) : renewalGrantKey(grantKey, token);
    const rejectedGrant = (token?: string) => token === undefined ? undefined : record.rejectedGrants.get(grantKeyFor(token));
    const saveTokens = async (result: SavedRenewal, input: RenewalAdoptionTokens, baseline = input) => {
      expire(result.tokens);
      try {
        const saved = await save(result.tokens, input, () => expire(result.tokens));
        result.superseded = saved?.superseded === true;
        if (!result.superseded) link(record, baseline, result);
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
      try {
        const rotation: Rotation = { tokens: Tokens.parse(await request()), input, baseline: tokens,
          adopted: hostAdoption, saveState: 'pending' };
        record.pendingSaves++;
        link(record, input, rotation);
        record.next.set(pendingSaveKey(rotation.tokens), rotation);
        return rotation;
      } catch (error) {
        if (input.refreshToken !== undefined && (error instanceof RenewalRejectedError
          || error instanceof RenewalAttemptError && error.outcome === 'rejected')) {
          record.rejectedGrants.set(grantKeyFor(input.refreshToken),
            { input: tokens, error: new RenewalRejectedError(error.failure, { cause: error }) });
        }
        throw error;
      }
    };
    const finishSave = (rotation: Rotation, state: 'finished' | 'refused', key = pendingSaveKey(rotation.tokens)) => {
      rotation.saveState = state;
      if (state === 'refused') rotation.tokens.expiresAt = 0;
      record.next.delete(key);
      record.pendingSaves--;
    };
    const saveRotation = async (rotation: Rotation) => {
      if (rotation.saveState !== 'pending') return;
      const key = pendingSaveKey(rotation.tokens);
      try {
        await saveTokens(rotation, rotation.input, rotation.baseline);
        finishSave(rotation, 'finished', key);
      } catch (error) {
        if (error instanceof RenewalAttemptError) finishSave(rotation, 'refused', key);
        throw error;
      }
    };
    const runLocal = async () => {
      const used = rejectedGrant(tokens.refreshToken)?.error;
      if (used) throw used;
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
      if (result !== 'wait') record.outbox.delete(report);
      return result;
    };
    const enqueue = (report: Report) => {
      record.outbox.add(report);
      return report;
    };
    const publishRotation = async (report: Report, rotation: Rotation, maySave: boolean) => {
      if (rotation.saveState === 'pending' && !maySave) {
        finishSave(rotation, 'refused');
      } else {
        try { await saveRotation(rotation); }
        catch (error) { if (!(error instanceof RenewalAttemptError)) throw error; }
      }
      if (rotation.superseded || rotation.saveState === 'refused') {
        report.result = { outcome: { kind: 'uncertain' } };
      }
      return publish(report);
    };

    const original = tokens;
    const hadReports = record.outbox.size > 0;
    let awaiting = false;
    let acknowledged: Rotation | undefined;
    let restoredSaveRefused = false;
    let rejection: RenewalRejectedError | undefined;
    for (const report of record.outbox) {
      const rotation = 'rotation' in report.result ? report.result.rotation : undefined;
      // An env-var caller can acknowledge its persisted refresh token without a bearer.
      const refreshOnly = 'envKey' in identity && original.accessToken === undefined
        && original.refreshToken !== undefined && original.refreshToken === rotation?.tokens.refreshToken;
      const matches = inLineage(record, original, report.input) || refreshOnly
        || !!rotation && pendingSave(rotation) && tokenSetKey(original) === tokenSetKey(rotation.baseline);
      const result = rotation ? await publishRotation(report, rotation, matches) : await publish(report);
      if (result === 'wait') awaiting = true;
      if (!matches) continue;
      if (rotation?.saveState === 'finished') acknowledged = rotation;
      if (rotation?.saveState === 'refused') restoredSaveRefused = true;
      if (result === 'needs_re_sign_in' || result === 'published' && 'outcome' in report.result
        && report.result.outcome.kind === 'rejected') {
        rejection = 'outcome' in report.result ? report.result.rejection ?? new RenewalRejectedError() : new RenewalRejectedError();
      }
    }

    if (restoredSaveRefused && !awaiting) throw new RenewalWaitError();
    const tip = lineageTip(record, original) ?? record.next.get(pendingSaveKey(original)) ?? acknowledged;
    if (tip && pendingSave(tip)) await saveRotation(tip);
    if (tip && usable(tip.tokens) && !awaiting) return tip;
    if (tip) {
      tokens = tip.tokens;
      adopted ||= !!tip.adopted;
    }
    if (!awaiting && rejection) throw rejection;
    if (!client) return runLocal();

    const used = rejectedGrant(tokens.refreshToken)?.error;
    const rejected = readRejections(record);
    const namedRejection = tokens.accessToken && rejected.has(tokens.accessToken)
      ? tokens.accessToken : record.lastRejected;
    const inputKey = tokenSetKey(tokens);
    const opId = record.admissions.get(inputKey) ?? randomUUID();
    record.admissions.set(inputKey, opId);
    const { accessToken, refreshToken, expiresAt } = tokens;
    const admission = await client.beforeRefresh({ identity, tokens: { accessToken, refreshToken, expiresAt }, opId }, namedRejection);
    const usableInput = () => {
      if (!usable(tokens)) throw new RenewalWaitError();
      return { tokens: Tokens.parse(tokens), adopted };
    };
    if (admission.kind === 'wait') {
      if (admission.publication) {
        const { outcome, ...permit } = admission.publication;
        record.admissions.delete(inputKey);
        if (outcome.kind !== 'success') enqueue({ permit, input: tokens, result: { outcome } });
      }
      if (used) throw used;
      return usableInput();
    }
    record.admissions.delete(inputKey);
    if (admission.kind === 'current') {
      if (usable(tokens) || outgoing(record, admission.tokens)) return usableInput();
      const current = { ...admission.tokens, refreshToken: admission.tokens.refreshToken ?? tokens.refreshToken };
      if (outgoing(record, current)) return usableInput();
      const result = { tokens: current, adopted: true };
      try { await saveTokens(result, tokens); }
      catch (error) {
        if (error instanceof RenewalAttemptError) throw new RenewalWaitError();
        throw error;
      }
      return result;
    }
    if (admission.kind === 'needs_re_sign_in') {
      if (hadReports && usable(tokens)) return usableInput();
      throw new RenewalRejectedError(used?.failure, { cause: used });
    }
    if (admission.kind === 'legacy') return hadReports && usable(tokens) ? usableInput() : runLocal();

    const grantInput = { ...tokens, ...admission.tokens };
    const permittedTip = lineageTip(record, grantInput);
    const permittedRejection = rejectedGrant(grantInput.refreshToken);
    const reportOnly = hadReports && usable(tokens);
    if (!admission.tokens.refreshToken || permittedTip || permittedRejection || reportOnly) {
      await publish(enqueue({ permit: admission.permit, input: tokens, result: { outcome: { kind: 'not_dispatched' } } }));
      if (reportOnly) return usableInput();
      if (permittedTip && inLineage(record, tokens, grantInput) && usable(permittedTip.tokens)) return permittedTip;
      if (permittedRejection && (inLineage(record, tokens, grantInput) || inLineage(record, tokens, permittedRejection.input))) {
        throw permittedRejection.error;
      }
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
      const refusal = outcome.kind === 'rejected' ? new RenewalRejectedError(attempt?.failure, { cause: attempt }) : undefined;
      const result = await publish(enqueue({ permit: admission.permit, input: tokens, result: { outcome, rejection: refusal } }));
      if (result === 'needs_re_sign_in' && !refusal) throw new RenewalRejectedError();
      if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
      throw refusal ?? new RenewalWaitError(attempt?.failure, { cause: attempt });
    }
    const report = enqueue({ permit: admission.permit, input: grantInput, result: { rotation } });
    const result = await publishRotation(report, rotation, true);
    if (!rotation.superseded) {
      if (result === 'needs_re_sign_in') throw new RenewalRejectedError();
      if (result === 'conflict' || result === 'invalid') throw new RenewalWaitError();
    }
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
