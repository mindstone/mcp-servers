import fs from 'node:fs';
import stateFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as Vitest from 'vitest';
import type { ConnectorRenewal, coordinateRefreshGrant, RenewalTokens } from '../src/client.js';
import { FakeBridge } from './fake-bridge.js';

type Tail<T extends readonly unknown[]> = T extends readonly [unknown, ...infer Rest] ? Rest : never;
type RenewalClient<Client> = new (statePath: string | undefined, logPrefix: string) => Client;
type InvalidGrantFailure = { kind: 'http'; code: 'invalid_grant'; status: 401 };

export function testRejectionTiming<Client extends Pick<ConnectorRenewal, 'refresh'>>(api: Pick<typeof Vitest, 'afterEach' | 'beforeEach' | 'expect' | 'it' | 'vi'>,
  Renewal: RenewalClient<Client>, coordinate: (renewal: Client, ...args: Tail<Parameters<typeof coordinateRefreshGrant>>) => Promise<unknown>,
  InvalidGrant: new (outcome: 'rejected', failure?: InvalidGrantFailure) => Error) {
  const { afterEach, beforeEach, expect, it, vi } = api;
  const identity = { provider: 'fixture', relativePath: 'credentials/fixture.json' };
  const input = { accessToken: 'original', refreshToken: 'initial', expiresAt: 0 };
  const rejected = { accessToken: 'rejected-fixture', refreshToken: 'rotated' };
  const fresh = { accessToken: 'fresh-fixture', refreshToken: 'fresh-refresh' };
  let directory: string;
  let bridge: FakeBridge;
  let renewal: Client;
  let rejection: string | undefined;

  const publications = () => bridge.calls.filter(call => call.op === 'publishRefresh')
    .map(call => call.publication?.outcome);
  const options = { getRejectedAccessToken: () => rejection };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-timing-'));
    bridge = new FakeBridge(directory);
    bridge.strictRenewals = true;
    renewal = new Renewal(bridge.statePath, '[fixture]');
    rejection = undefined;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => bridge.fetch(url, init));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(directory, { recursive: true, force: true });
  });


  const last = { accessToken: 'last-fixture', refreshToken: 'last-refresh' };
  const rotations = (beforeResult: () => void = () => {}) => {
    let next = input.refreshToken;
    const issued = [rejected, fresh, last].values();
    return vi.fn(async (tokens: { refreshToken?: string }) => {
      if (tokens.refreshToken !== next) throw new InvalidGrant('rejected');
      const result = issued.next().value;
      if (!result) throw new Error('Unexpected fixture renewal');
      next = result.refreshToken;
      beforeResult();
      return result;
    });
  };
  const requestTokens = (grant: ReturnType<typeof rotations>) => grant.mock.calls.map(([tokens]) => tokens.refreshToken);
  const admit = () => bridge.calls.filter(call => call.op === 'beforeRefresh');
  const reports = () => bridge.calls.filter(call => call.op === 'publishRefresh').map(call => call.publication!);
  const replacement = { accessToken: 'replacement-access', refreshToken: 'replacement-refresh', expiresAt: 0 };

  it.each(['permit', 'legacy', 'standalone'])('T1 follows the spent input to its own lineage tip (%s)', async mode => {
    bridge.admission = mode;
    if (mode === 'standalone') renewal = new Renewal(undefined, '[fixture]');
    const grant = vi.fn(async () => fresh).mockResolvedValueOnce(rejected);
    const save = vi.fn();
    await renewal.refresh(identity, input, grant, save);
    bridge.replaceSignIn(identity, replacement);
    await renewal.refresh(identity, replacement, grant, save);
    await expect(renewal.refresh(identity, input, grant, save)).resolves.toEqual(rejected);
    expect(grant).toHaveBeenCalledTimes(2);
  });

  it.each(['legacy', 'standalone'])('T1 renews an unusable tip in the original lineage (%s)', async mode => {
    bridge.admission = mode;
    if (mode === 'standalone') renewal = new Renewal(undefined, '[fixture]');
    const grant = vi.fn(async (_tokens: { refreshToken?: string }) => last)
      .mockResolvedValueOnce(rejected).mockResolvedValueOnce(fresh);
    const save = vi.fn();
    await renewal.refresh(identity, input, grant, save);
    await renewal.refresh(identity, replacement, grant, save);
    await expect(renewal.refresh(identity, { ...input, accessToken: 'stale-access' }, grant, save, undefined,
      { rejectedAccessToken: rejected.accessToken })).resolves.toEqual(last);
    expect(requestTokens(grant)).toEqual([input.refreshToken, replacement.refreshToken, rejected.refreshToken]);
  });

  it('T2 asks for current from an unusable tip after a superseded save', async () => {
    const grant = vi.fn(async () => rejected);
    const save = vi.fn().mockResolvedValueOnce({ superseded: true });
    await renewal.refresh(identity, input, grant, save);
    bridge.admission = 'current';
    rejection = rejected.accessToken;
    for (let call = 0; call < 3; call++) {
      await expect(renewal.refresh(identity, input, grant, save, undefined, options)).resolves.toEqual(bridge.current);
    }
    expect(admit()[1].grant?.tokens).toMatchObject(rejected);
    expect(grant).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('T3 keeps a waiting report and leaves the usable disk tokens when the host returns stale current (same refresh: %s)', async sameRefresh => {
    bridge.publication = 'wait';
    const caller = { ...replacement, refreshToken: sameRefresh ? rejected.refreshToken : replacement.refreshToken,
      expiresAt: Date.now() + 60_000 };
    const grant = vi.fn(async () => rejected);
    const save = vi.fn();
    await renewal.refresh(identity, input, grant, save);
    bridge.admission = 'current';
    Object.assign(bridge.current, { ...(sameRefresh ? rejected : input), expiresAt: caller.expiresAt });
    await expect(renewal.refresh(identity, caller, grant, save)).resolves.toEqual(caller);
    expect(bridge.publicationBodies).toEqual([bridge.publicationBodies[0], bridge.publicationBodies[0]]);
    bridge.publication = sameRefresh ? 'conflict' : 'published';
    await expect(renewal.refresh(identity, caller, grant, save)).resolves.toEqual(caller);
    expect(bridge.publicationBodies).toHaveLength(3);
    expect(new Set(bridge.publicationBodies).size).toBe(1);
    expect(save).toHaveBeenCalledOnce();
    expect(grant).toHaveBeenCalledOnce();
  });

  it('T3 publishes a non-dispatch for a spent permit while the original report is waiting', async () => {
    bridge.strictRenewals = false;
    bridge.permitRefreshToken = input.refreshToken;
    bridge.publication = 'wait';
    const grant = vi.fn(async () => rejected);
    const save = vi.fn();
    await renewal.refresh(identity, input, grant, save);
    await expect(renewal.refresh(identity, replacement, grant, save))
      .rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(publications()).toEqual([
      { kind: 'success', tokens: rejected }, { kind: 'success', tokens: rejected }, { kind: 'not_dispatched' },
    ]);
    expect(grant).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });

  it('C5 fences a predecessor after saving a host current', async () => {
    bridge.admission = 'current';
    const adopted = { ...bridge.current };
    const grant = vi.fn();
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save)).resolves.toEqual(adopted);
    Object.assign(bridge.current, { ...input, expiresAt: adopted.expiresAt });
    await expect(renewal.refresh(identity, adopted, grant, save, undefined,
      { rejectedAccessToken: adopted.accessToken })).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(grant).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("T5 admits the replacement on its first call after losing a rejection report's acknowledgement", async () => {
    bridge.loseNextAcknowledgement = true;
    const grant = vi.fn(async (_tokens: { refreshToken?: string }) => fresh)
      .mockRejectedValueOnce(new InvalidGrant('rejected'));
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save)).rejects.toThrow('invalid_grant');
    bridge.replaceSignIn(identity, replacement);
    await expect(renewal.refresh(identity, replacement, grant, save)).resolves.toEqual(fresh);
    expect(requestTokens(grant)).toEqual([input.refreshToken, replacement.refreshToken]);
  });

  it('keeps the original HTTP rejection status when acknowledging a report again', async () => {
    bridge.loseNextAcknowledgement = true;
    const failure = { kind: 'http', code: 'invalid_grant', status: 401 } as const;
    const grant = vi.fn(async () => { throw new InvalidGrant('rejected', failure); });
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save)).rejects.toMatchObject({ failure });
    await expect(renewal.refresh(identity, input, grant, save)).rejects.toMatchObject({ failure });
    expect(grant).toHaveBeenCalledOnce();
    expect(bridge.publicationBodies).toEqual([bridge.publicationBodies[0], bridge.publicationBodies[0]]);
  });

  it('T6 serializes a different sign-in without giving it the running flight result', async () => {
    renewal = new Renewal(undefined, '[fixture]');
    let start!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { start = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const grant = vi.fn(async (_tokens: { refreshToken?: string }) => fresh).mockImplementationOnce(async () => {
      start();
      await paused;
      return rejected;
    });
    const save = vi.fn();
    const first = renewal.refresh(identity, input, grant, save);
    await entered;
    const second = renewal.refresh(identity, replacement, grant, save, undefined,
      { rejectedAccessToken: replacement.accessToken });
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([rejected, fresh]);
    expect(requestTokens(grant)).toEqual([input.refreshToken, replacement.refreshToken]);
  });

  it('T8 reaches admission with an owed sign-in, then clears the old report after the epoch changes', async () => {
    bridge.publication = 'wait';
    const grant = vi.fn(async () => fresh).mockResolvedValueOnce(rejected);
    const save = vi.fn();
    await renewal.refresh(identity, input, grant, save);
    bridge.beforeAdmission = () => {
      if (admit().length !== 2) return;
      bridge.replaceSignIn(identity, replacement);
      bridge.persistedRefreshToken = undefined;
      bridge.publication = 'published';
    };
    await expect(renewal.refresh(identity, replacement, grant, save)).resolves.toEqual(fresh);
    // The old report still awaited acknowledgement while the new success was published.
    bridge.admission = 'current';
    await expect(renewal.refresh(identity, fresh, grant, save)).resolves.toEqual(fresh);
    expect(reports().map(report => report.opId)).toEqual([
      reports()[0].opId, reports()[0].opId, reports()[2].opId, reports()[0].opId,
    ]);
  });

  it('F6 scopes string grant keys to the refresh token', async () => {
    renewal = new Renewal(undefined, '[fixture]');
    const grant = vi.fn(async () => fresh).mockRejectedValueOnce(new InvalidGrant('rejected'));
    const save = vi.fn();
    const opts = { grantKey: 'fixture-client' };
    await expect(renewal.refresh(identity, input, grant, save, undefined, opts)).rejects.toThrow();
    await expect(renewal.refresh(identity, replacement, grant, save, undefined, opts)).resolves.toEqual(fresh);
  });

  it('F7 sends only token fields in a retry admission', async () => {
    const grant = vi.fn(async (): Promise<RenewalTokens> => fresh)
      .mockResolvedValueOnce({ ...rejected, oauthResponse: { fixture: true } });
    const save = vi.fn(() => { rejection = rejected.accessToken; });
    await expect(renewal.refresh(identity, input, grant, save, undefined, options)).resolves.toEqual(fresh);
    expect(admit()[1].grant?.tokens).toEqual({ ...rejected, expiresAt: 0 });
  });

  it.each(['permit', 'legacy', 'standalone'])('saves an expired bearer and renews with the rotated grant (%s)', async mode => {
    bridge.admission = mode;
    if (mode === 'standalone') renewal = new Renewal(undefined, '[fixture]');
    const grant = rotations(() => { rejection = rejected.accessToken; });
    const save = vi.fn();
    const leader = renewal.refresh(identity, input, grant, save);
    const joined = renewal.refresh(identity, input, grant, save, undefined, options);
    await expect(Promise.all([leader, joined])).resolves.toEqual([fresh, fresh]);
    expect(requestTokens(grant)).toEqual([input.refreshToken, rejected.refreshToken]);
    expect(save.mock.calls[0]?.[0]).toMatchObject(rejected);
    expect(save.mock.calls[0]?.[0].expiresAt).toBeLessThan(Date.now());
    if (mode === 'permit') {
      expect(publications()).toEqual([{ kind: 'success', tokens: save.mock.calls[0][0] }, { kind: 'success', tokens: fresh }]);
    } else {
      expect(publications()).toEqual([]);
    }
  });

  it('expires the first report if rejection arrives while reading coordinator state', async () => {
    const open = stateFs.open.bind(stateFs);
    let publicationRead = false;
    vi.spyOn(stateFs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (publicationRead) {
        publicationRead = false;
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          rejection = rejected.accessToken;
        };
      }
      return file;
    });
    const grant = rotations();
    const save = async (tokens: RenewalTokens) => { publicationRead = tokens.accessToken === rejected.accessToken; };
    await expect(renewal.refresh(identity, input, grant, save, undefined, options)).resolves.toEqual(fresh);
    expect(publications()[0]).toMatchObject({ kind: 'success', tokens: rejected });
    expect((publications()[0]?.tokens as RenewalTokens).expiresAt).toBeLessThan(Date.now());
  });

  it('names a rejection learned after the report and publishes once per opId', async () => {
    bridge.beforePublish = () => { rejection = rejected.accessToken; };
    const grant = rotations();
    await expect(renewal.refresh(identity, input, grant, vi.fn(), undefined, options)).resolves.toEqual(fresh);
    expect(requestTokens(grant)).toEqual([input.refreshToken, rejected.refreshToken]);
    expect(admit().map(call => call.rejectedAccessToken)).toEqual([undefined, rejected.accessToken]);
    expect(publications()).toEqual([{ kind: 'success', tokens: rejected }, { kind: 'success', tokens: fresh }]);
    expect(new Set(reports().map(report => report.opId)).size).toBe(2);
  });

  it.each(['not received', 'receipt recorded'])('resends the original report after lost acknowledgement (%s)', async mode => {
    bridge.publication = mode === 'not received' ? 'wait' : 'published';
    bridge.loseNextAcknowledgement = true;
    bridge.beforePublish = () => { rejection = rejected.accessToken; };
    const grant = rotations();
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save, undefined, options))
      .rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(admit()).toHaveLength(1);
    bridge.publication = 'published';
    await expect(renewal.refresh(identity, rejected, grant, save, undefined, options)).resolves.toEqual(fresh);
    expect(reports()).toHaveLength(3);
    expect(reports()[1]).toEqual(reports()[0]);
    expect(requestTokens(grant)).toEqual([input.refreshToken, rejected.refreshToken]);
  });

  it.each([false, true])('shares the settling flight with a late caller (reports rejection: %s)', async rejects => {
    renewal = new Renewal(undefined, '[fixture]');
    const grant = rotations();
    let joiner: Promise<RenewalTokens> | undefined;
    const join = async () => {
      // Join after the old flight deleted itself, before its public promise settled.
      for (let turn = 0; turn < 6; turn++) await Promise.resolve();
      joiner = renewal.refresh(identity, input, grant, save, undefined,
        { rejectedAccessToken: rejects ? rejected.accessToken : undefined });
    };
    const save = async () => { void join(); };
    const leader = renewal.refresh(identity, input, grant, save);
    const [result] = await Promise.allSettled([leader]);
    await Promise.allSettled([joiner!]);
    expect(joiner).toBe(leader);
    expect(grant).toHaveBeenCalledTimes(1);
    if (rejects) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'TEMPORARY_AUTH_ERROR' } });
    else expect(result).toEqual({ status: 'fulfilled', value: rejected });
  });

  it('does not spend the same refresh token at the public settlement boundary', async () => {
    renewal = new Renewal(undefined, '[fixture]');
    const grant = rotations();
    let joiner!: Promise<PromiseSettledResult<RenewalTokens>[]>;
    const arrive = async () => {
      for (let turn = 0; turn < 9; turn++) await Promise.resolve();
      return Promise.allSettled([renewal.refresh(identity, input, grant, save)]);
    };
    const save = async () => { joiner = arrive(); };
    const leader = renewal.refresh(identity, input, grant, save);
    const results = [...await Promise.allSettled([leader]), ...await joiner];
    expect(requestTokens(grant)).toEqual([input.refreshToken]);
    expect(results).toEqual([
      { status: 'fulfilled', value: rejected }, { status: 'fulfilled', value: rejected },
    ]);
  });

  it.each([false, true])('remembers a refused rotation after a lost acknowledgement (getter: %s)', async withGetter => {
    bridge.loseNextAcknowledgement = true;
    const grant = rotations();
    const first = { ...rejected, expiresAt: Date.now() + 3600000 };
    grant.mockResolvedValueOnce(first).mockResolvedValueOnce(fresh);
    let saving!: () => void;
    let resume!: () => void;
    const enteredSave = new Promise<void>(resolve => { saving = resolve; });
    const pauseSave = new Promise<void>(resolve => { resume = resolve; });
    const saved: RenewalTokens[] = [];
    const save = vi.fn(async (tokens: RenewalTokens, _input, expiryForSave: () => RenewalTokens['expiresAt']) => {
      if (tokens.accessToken === first.accessToken) {
        saving();
        await pauseSave;
      }
      saved.push({ ...tokens, expiresAt: expiryForSave() });
    });
    const firstCall = expect(renewal.refresh(identity, input, grant, save, undefined, options))
      .rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    await enteredSave;
    rejection = rejected.accessToken;
    resume();
    await firstCall;
    rejection = undefined;
    await expect(renewal.refresh(identity, first, grant, save, undefined, withGetter ? options : undefined))
      .resolves.toEqual(fresh);
    expect(publications()).toEqual([
      { kind: 'success', tokens: saved[0] },
      { kind: 'success', tokens: saved[0] },
      { kind: 'success', tokens: fresh },
    ]);
    expect(saved[0].expiresAt).toBe(0);
    expect(requestTokens(grant)).toEqual([input.refreshToken, rejected.refreshToken]);
  });

  it('resends identical report bytes after the caller mutates its tokens', async () => {
    bridge.loseNextAcknowledgement = true;
    const result = { ...fresh, expiresAt: Date.now() + 3600000, extra: { scope: 'fixture' } };
    const grant = vi.fn(async () => structuredClone(result));
    const save = vi.fn();
    const received = await renewal.refresh(identity, input, grant, save);
    received.expiresAt = 0;
    (received.extra as typeof result.extra).scope = 'changed';
    const replay = await Promise.allSettled([renewal.refresh(identity, result, grant, save)]);
    expect(bridge.publicationBodies).toHaveLength(2);
    expect(bridge.publicationBodies[1]).toBe(bridge.publicationBodies[0]);
    expect(replay).toEqual([{ status: 'fulfilled', value: result }]);
    expect(grant).toHaveBeenCalledOnce();
  });

  it('lets a replacement sign-in renew when the old report would wait forever', async () => {
    bridge.loseNextAcknowledgement = true;
    const replacement = { accessToken: 'replacement-access', refreshToken: 'replacement-refresh', expiresAt: 0 };
    const grant = vi.fn(async (tokens: { refreshToken?: string }) => tokens.refreshToken === input.refreshToken ? fresh : last);
    const save = vi.fn(async (tokens: RenewalTokens) => { bridge.persistedRefreshToken = tokens.refreshToken; });
    await expect(renewal.refresh(identity, input, grant, save)).resolves.toEqual(fresh);
    bridge.replaceSignIn(identity, replacement);
    await expect(renewal.refresh(identity, replacement, grant, save)).resolves.toEqual(last);
    expect(requestTokens(grant)).toEqual([input.refreshToken, replacement.refreshToken]);
    expect(publications()).toEqual([
      { kind: 'success', tokens: fresh }, { kind: 'success', tokens: fresh }, { kind: 'success', tokens: last },
    ]);
  });

  it('does not save a stale current reply over a rotation with a lost acknowledgement', async () => {
    bridge.loseNextAcknowledgement = true;
    bridge.publication = 'wait';
    const grant = vi.fn(async () => ({ ...rejected, expiresAt: Date.now() + 3600000 }));
    const saved: RenewalTokens[] = [];
    const save = vi.fn(async (tokens: RenewalTokens, _input, expiryForSave: () => RenewalTokens['expiresAt']) => {
      saved.push({ ...tokens, expiresAt: expiryForSave() });
    });
    await expect(renewal.refresh(identity, input, grant, save)).resolves.toMatchObject(rejected);
    bridge.publication = 'published';
    bridge.admission = 'current';
    Object.assign(bridge.current, { ...input, expiresAt: Date.now() + 3600000 });
    const replay = await Promise.allSettled([renewal.refresh(identity, saved[0], grant, save, undefined,
      { rejectedAccessToken: rejected.accessToken })]);
    expect(saved).toEqual([expect.objectContaining(rejected)]);
    expect(replay).toEqual([{ status: 'rejected', reason: expect.objectContaining({ code: 'TEMPORARY_AUTH_ERROR' }) }]);
    expect(admit()).toHaveLength(2);
    expect(grant).toHaveBeenCalledOnce();
  });

  it('remembers a refused refresh token when only its access token changes in legacy mode', async () => {
    bridge.admission = 'legacy';
    const grant = vi.fn(async () => { throw new InvalidGrant('rejected'); });
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save)).rejects.toThrow();
    await expect(renewal.refresh(identity, { ...input, accessToken: 'changed-access' }, grant, save))
      .rejects.toThrow('invalid_grant');
    expect(requestTokens(grant)).toEqual([input.refreshToken]);
  });

  it('refuses a host current bearer already rejected in an earlier flight', async () => {
    bridge.admission = 'legacy';
    const grant = vi.fn(async () => { throw new InvalidGrant('rejected'); });
    const save = vi.fn();
    await expect(renewal.refresh(identity, input, grant, save, undefined,
      { rejectedAccessToken: bridge.current.accessToken })).rejects.toThrow();
    bridge.admission = 'current';
    await expect(renewal.refresh(identity, input, grant, save))
      .rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(save).toHaveBeenCalledWith({ ...bridge.current, expiresAt: 0 }, input, expect.any(Function));
    expect(grant).toHaveBeenCalledOnce();
  });

  it('returns a temporary failure when both access tokens are refused', async () => {
    const grant = rotations();
    const request = async (refreshToken: string) => {
      const tokens = await grant({ refreshToken });
      rejection = tokens.accessToken;
      return { ok: true as const, token: { access_token: tokens.accessToken, refresh_token: tokens.refreshToken, expires_in: 3600 } };
    };
    const save = vi.fn(async () => ({ success: true }));
    await expect(coordinate(renewal, identity, input.refreshToken, request, save, 3600, options))
      .resolves.toEqual({ ok: false, failure: { kind: 'retry' } });
    expect(save.mock.calls).toHaveLength(2);
    expect(requestTokens(grant)).toEqual([input.refreshToken, rejected.refreshToken]);
  });
}
