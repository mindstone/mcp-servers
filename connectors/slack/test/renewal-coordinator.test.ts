import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SlackTokenProvider } from '../src/tokenProvider.js';
import { SLACK_REFRESH_AUTH_REJECTED_ERRORS } from '../src/types.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const slots = ['bot', 'user'] as const;
type Slot = typeof slots[number];
type WireRequest = {
  op: 'beforeRefresh' | 'publishRefresh';
  grant?: { identity: { provider: string; relativePath: string }; opId: string; tokens: Record<string, unknown> };
  identity?: { provider: string; relativePath: string };
  publication?: { grantId: string; epoch: string; revision: number; opId: string; outcome: { kind: string; tokens?: Record<string, unknown> } };
};
const initial = {
  botToken: 'example-bot-old', userToken: 'example-user-old',
  botRefreshToken: 'example-bot-refresh', userRefreshToken: 'example-user-refresh',
  botExpiresAt: 1, userExpiresAt: 1, hostExtension: { preserved: true },
};
const acquire = (provider: SlackTokenProvider, slot: Slot) => slot === 'bot' ? provider.getBotToken() : provider.getUserToken();
const fresh = { accessToken: 'example-current', refreshToken: 'example-current-refresh', expiresAt: Date.now() + 43_200_000 };
const rotated = { ok: true, access_token: 'example-rotated', refresh_token: 'example-rotated-refresh', expires_in: 43200 };
const reply = (result: unknown) => Response.json({ success: true, result });
const permit = (request: WireRequest) => ({ grantId: 'example-grant', epoch: 'example-epoch', revision: 1, opId: request.grant!.opId });
const permission = (request: WireRequest) => ({ kind: 'permit', permit: permit(request), tokens: { refreshToken: 'example-permitted-refresh' } });

describe('optional renewal coordinator', () => {
  let dir: string;
  let file: string;
  let statePath: string;
  let requests: WireRequest[];
  let coordinate: (request: WireRequest) => Response | Promise<Response>;
  let slack: () => Response | Promise<Response>;
  let slackBodies: URLSearchParams[];
  let fetcher: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.mocked(fs.renameSync).mockReset().mockImplementation((await vi.importActual<typeof import('node:fs')>('node:fs')).renameSync);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-renewal-'));
    fs.mkdirSync(path.join(dir, 'workspaces'));
    file = path.join(dir, 'workspaces', 'T123.json');
    fs.writeFileSync(file, JSON.stringify(initial));
    statePath = path.join(dir, 'coordinator.json');
    fs.writeFileSync(statePath, JSON.stringify({ port: 43210, token: 'example-coordinator-secret' }));
    vi.stubEnv('SLACK_RENEWAL_COORDINATOR_STATE', statePath);
    vi.stubEnv('SLACK_DISABLE_REFRESH', '0');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    requests = [];
    slackBodies = [];
    coordinate = request => request.op === 'beforeRefresh' ? reply(permission(request)) : reply('published');
    slack = () => Response.json(rotated);
    fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (url === 'https://slack.com/api/oauth.v2.access') {
        slackBodies.push(new URLSearchParams(String(init.body)));
        return slack();
      }
      expect(url).toBe('http://127.0.0.1:43210/credentials/renewal');
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toMatchObject({ Authorization: 'Bearer example-coordinator-secret' });
      const request = JSON.parse(String(init.body)) as WireRequest;
      requests.push(request);
      return coordinate(request);
    });
    vi.stubGlobal('fetch', fetcher);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const provider = () => new SlackTokenProvider(dir, 'T123', 'example-client', 'example-secret');
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));

  it.each(slots)('installs current %s tokens and preserves the other slot and metadata', async slot => {
    coordinate = () => reply({ kind: 'current', tokens: fresh });
    expect(await acquire(provider(), slot)).toBe(fresh.accessToken);
    expect(slackBodies).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].grant).toMatchObject({ identity: { provider: 'slack', relativePath: `workspaces/T123.json#${slot}` },
      tokens: { accessToken: initial[`${slot}Token`], refreshToken: initial[`${slot}RefreshToken`], expiresAt: 1 } });
    const other = slot === 'bot' ? 'user' : 'bot';
    expect(disk()).toMatchObject({ [`${slot}Token`]: fresh.accessToken, [`${slot}RefreshToken`]: fresh.refreshToken,
      [`${slot}ExpiresAt`]: fresh.expiresAt, [`${other}Token`]: initial[`${other}Token`], hostExtension: initial.hostExtension });
  });

  it.each(slots)('keeps the existing %s refresh token when current omits it', async slot => {
    coordinate = () => reply({ kind: 'current', tokens: { accessToken: fresh.accessToken, expiresAt: fresh.expiresAt } });
    expect(await acquire(provider(), slot)).toBe(fresh.accessToken);
    expect(disk()).toMatchObject({ [`${slot}Token`]: fresh.accessToken,
      [`${slot}RefreshToken`]: initial[`${slot}RefreshToken`], [`${slot}ExpiresAt`]: fresh.expiresAt });
    expect(slackBodies).toHaveLength(0);
  });

  it.each(slots)('uses the permitted %s refresh token and persists before publishing success', async slot => {
    coordinate = request => {
      if (request.op === 'beforeRefresh') return reply(permission(request));
      expect(disk()[`${slot}Token`]).toBe(rotated.access_token);
      expect(request.identity).toEqual({ provider: 'slack', relativePath: `workspaces/T123.json#${slot}` });
      expect(request.publication).toMatchObject({ opId: requests[0].grant!.opId,
        outcome: { kind: 'success', tokens: { accessToken: rotated.access_token, refreshToken: rotated.refresh_token } } });
      return reply('published');
    };
    expect(await acquire(provider(), slot)).toBe(rotated.access_token);
    expect(slackBodies).toHaveLength(1);
    expect(slackBodies[0].get('refresh_token')).toBe('example-permitted-refresh');
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh']);
  });

  it.each(slots)('waits with a usable %s access token, then returns a transient error after expiry', async slot => {
    const expiresAt = Date.now() + 60_000;
    fs.writeFileSync(file, JSON.stringify({ ...initial, [`${slot}ExpiresAt`]: expiresAt }));
    coordinate = () => reply({ kind: 'wait' });
    const tp = provider();
    const contents = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    expect(await acquire(tp, slot)).toBe(initial[`${slot}Token`]);
    expect(fs.renameSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(contents);
    expect(fs.statSync(file)).toMatchObject({ ino: stat.ino, mtimeMs: stat.mtimeMs });
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).not.toContain('"event":"refresh_success"');
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    await expect(acquire(tp, slot)).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(requests[0].grant!.opId).toBe(requests[1].grant!.opId);
    expect(slackBodies).toHaveLength(0);
  });

  it.each(slots)('maps needs_re_sign_in for %s onto the existing rejection path', async slot => {
    coordinate = () => reply({ kind: 'needs_re_sign_in' });
    await expect(acquire(provider(), slot)).rejects.toMatchObject({ code: 'REFRESH_AUTH_REJECTED' });
    expect(slackBodies).toHaveLength(0);
    expect(disk()).toEqual(initial);
  });

  it.each(slots)('keeps legacy %s refresh behaviour', async slot => {
    coordinate = () => reply({ kind: 'legacy' });
    expect(await acquire(provider(), slot)).toBe(rotated.access_token);
    expect(slackBodies[0].get('refresh_token')).toBe(initial[`${slot}RefreshToken`]);
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh']);
  });

  it.each(slots)('keeps unconfigured %s refresh behaviour', async slot => {
    vi.stubEnv('SLACK_RENEWAL_COORDINATOR_STATE', '');
    expect(await acquire(provider(), slot)).toBe(rotated.access_token);
    expect(slackBodies[0].get('refresh_token')).toBe(initial[`${slot}RefreshToken`]);
    expect(requests).toHaveLength(0);
  });

  it.each(['unconfigured', 'legacy'] as const)('keeps permissive refresh parsing in %s mode', async mode => {
    if (mode === 'unconfigured') vi.stubEnv('SLACK_RENEWAL_COORDINATOR_STATE', '');
    else coordinate = () => reply({ kind: 'legacy' });
    slack = () => Response.json({ ok: true, access_token: rotated.access_token });
    expect(await provider().getBotToken()).toBe(rotated.access_token);
    expect(disk().botRefreshToken).toBe(initial.botRefreshToken);
    expect(requests.filter(r => r.op === 'publishRefresh')).toHaveLength(0);
  });

  it.each(['unconfigured', 'legacy'] as const)('keeps HTTP auth errors transient in %s mode', async mode => {
    if (mode === 'unconfigured') vi.stubEnv('SLACK_RENEWAL_COORDINATOR_STATE', '');
    else coordinate = () => reply({ kind: 'legacy' });
    slack = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await expect(provider().getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(requests.filter(r => r.op === 'publishRefresh')).toHaveLength(0);
  });

  it('retries a lost admission reply with the same operation ID, then resumes', async () => {
    coordinate = request => {
      if (requests.length === 1) throw new Error('Example lost reply');
      return request.op === 'beforeRefresh' ? reply(permission(request)) : reply('published');
    };
    const tp = provider();
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(slackBodies).toHaveLength(0);
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(requests[1].grant!.opId).toBe(requests[0].grant!.opId);
    expect(slackBodies).toHaveLength(1);
  });

  it.each(['missing', 'network', 'http', 'malformed', 'symlink', 'oversized'] as const)('waits when configured coordinator is unavailable (%s)', async failure => {
    if (failure === 'missing') fs.unlinkSync(statePath);
    if (failure === 'symlink') {
      fs.renameSync(statePath, `${statePath}.actual`);
      fs.symlinkSync(`${statePath}.actual`, statePath);
    }
    if (failure === 'oversized') fs.writeFileSync(statePath, ' '.repeat(65537));
    coordinate = () => {
      if (failure === 'network') throw new Error('Example offline');
      return failure === 'http' ? new Response('', { status: 503 }) : reply({ kind: 'permit', permit: {} });
    };
    await expect(provider().getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(slackBodies).toHaveLength(0);
    expect(disk()).toEqual(initial);
  });

  it('retries a lost success publication while the new access token remains usable', async () => {
    let publications = 0;
    coordinate = request => {
      if (request.op === 'beforeRefresh') return reply(permission(request));
      if (++publications === 1) throw new Error('Example lost publication');
      return reply('published');
    };
    const tp = provider();
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    await vi.waitFor(() => expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh']));
    expect(requests[1].publication).toEqual(requests[2].publication);
    expect(slackBodies).toHaveLength(1);
  });

  it.each(slots)('preserves a sibling write during a %s refresh and publishes the rotation', async slot => {
    const sibling = slot === 'bot' ? 'user' : 'bot';
    const siblingWrite = { ...initial, [`${sibling}Token`]: 'example-sibling-current',
      [`${sibling}RefreshToken`]: 'example-sibling-refresh', [`${sibling}ExpiresAt`]: fresh.expiresAt,
      hostExtension: { preserved: false } };
    slack = () => {
      fs.writeFileSync(file, JSON.stringify(siblingWrite));
      return Response.json(rotated);
    };
    expect(await acquire(provider(), slot)).toBe(rotated.access_token);
    expect(disk()).toMatchObject({ [`${slot}Token`]: rotated.access_token,
      [`${slot}RefreshToken`]: rotated.refresh_token, [`${sibling}Token`]: siblingWrite[`${sibling}Token`],
      [`${sibling}RefreshToken`]: siblingWrite[`${sibling}RefreshToken`],
      [`${sibling}ExpiresAt`]: fresh.expiresAt, hostExtension: siblingWrite.hostExtension });
    expect(requests[1].publication!.outcome).toMatchObject({ kind: 'success',
      tokens: { accessToken: rotated.access_token, refreshToken: rotated.refresh_token } });
    expect(slackBodies).toHaveLength(1);
  });

  it.each(slots)('retries the same %s success after a lost reply and a sibling write', async slot => {
    let publications = 0;
    coordinate = request => {
      if (request.op === 'beforeRefresh') return reply(permission(request));
      if (++publications === 1) throw new Error('Example lost publication');
      return reply('published');
    };
    const tp = provider();
    expect(await acquire(tp, slot)).toBe(rotated.access_token);
    const sibling = slot === 'bot' ? 'user' : 'bot';
    const saved = { ...disk(), [`${sibling}Token`]: 'example-sibling-current',
      [`${sibling}RefreshToken`]: 'example-sibling-refresh', [`${sibling}ExpiresAt`]: fresh.expiresAt };
    fs.writeFileSync(file, JSON.stringify(saved));
    expect(await acquire(tp, slot)).toBe(rotated.access_token);
    await vi.waitFor(() => expect(publications).toBe(2));
    expect(requests[2].publication).toEqual(requests[1].publication);
    expect(requests[2].publication!.outcome.kind).toBe('success');
    expect(disk()).toEqual(saved);
    expect(slackBodies).toHaveLength(1);
  });

  it.each(['clientId', 'clientSecret', 'appKind', 'appId'] as const)(
    'does not publish a saved rotation as success after shared %s changes', async field => {
      let publications = 0;
      coordinate = request => {
        if (request.op === 'beforeRefresh') return reply(permission(request));
        if (++publications === 1) throw new Error('Example lost publication');
        return reply('published');
      };
      const tp = provider();
      expect(await tp.getBotToken()).toBe(rotated.access_token);
      const replacement = { ...disk(), [field]: field === 'appKind' ? 'own' : 'example-new-app' };
      fs.writeFileSync(file, JSON.stringify(replacement));
      expect(await tp.getBotToken()).toBe(rotated.access_token);
      await vi.waitFor(() => expect(publications).toBe(2));
      expect(requests[2].publication!.outcome).toEqual({ kind: 'uncertain' });
      expect(disk()).toEqual(replacement);
      expect(slackBodies).toHaveLength(1);
    });

  it.each(slots)('does not delay valid %s requests on a hung owed publication, but holds a refresh', async slot => {
    let release!: (response: Response) => void;
    const hung = new Promise<Response>(resolve => { release = resolve; });
    let publications = 0;
    coordinate = request => {
      if (request.op === 'beforeRefresh') return reply(permission(request));
      publications++;
      if (publications === 1) throw new Error('Example lost publication');
      return publications === 2 ? hung : reply('published');
    };
    // Inside the refresh buffer, this access token is still valid for Slack calls.
    slack = () => Response.json({ ...rotated, expires_in: 60 });
    const tp = provider();
    expect(await acquire(tp, slot)).toBe(rotated.access_token);
    let refresh: Promise<string | null> | undefined;
    try {
      const valid = Promise.all([acquire(tp, slot), acquire(tp, slot), acquire(tp, slot)]);
      let completed = false;
      valid.then(() => { completed = true; }, () => { completed = true; });
      await vi.waitFor(() => expect(completed).toBe(true));
      expect(await valid).toEqual([rotated.access_token, rotated.access_token, rotated.access_token]);
      await vi.waitFor(() => expect(publications).toBe(2));
      expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh']);
      expect(slackBodies).toHaveLength(1);

      vi.spyOn(Date, 'now').mockReturnValue(disk()[`${slot}ExpiresAt`] + 1);
      let refreshed = false;
      refresh = acquire(tp, slot);
      refresh.then(() => { refreshed = true; }, () => { refreshed = true; });
      // Let the expired request observe disk and join the existing publication.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(refreshed).toBe(false);
      expect(publications).toBe(2);
      expect(slackBodies).toHaveLength(1);
      expect(requests.filter(r => r.op === 'beforeRefresh')).toHaveLength(1);
      release(reply('published'));
      expect(await refresh).toBe(rotated.access_token);
      expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh', 'beforeRefresh', 'publishRefresh']);
      expect(requests[1].publication).toEqual(requests[2].publication);
      expect(requests[3].grant!.opId).not.toBe(requests[0].grant!.opId);
      expect(slackBodies).toHaveLength(2);
    } finally {
      release(reply('published'));
      await refresh;
    }
  });

  it('keeps using an unexpired access token while an uncertain outcome awaits publication', async () => {
    const expiresAt = Date.now() + 60_000;
    fs.writeFileSync(file, JSON.stringify({ ...initial, botExpiresAt: expiresAt }));
    slack = () => { throw new Error('Example dispatched connection loss'); };
    coordinate = request => request.op === 'beforeRefresh' ? reply(permission(request)) : reply('wait');
    const tp = provider();
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(await tp.getBotToken()).toBe(initial.botToken);
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(requests.filter(r => r.op === 'beforeRefresh')).toHaveLength(1);
    expect(slackBodies).toHaveLength(1);
    for (const request of requests.filter(r => r.op === 'publishRefresh')) {
      expect(request.publication).toEqual(requests[1].publication);
      expect(request.publication!.outcome.kind).toBe('uncertain');
    }
  });

  it.each(slots)('uses an unexpired %s token while the coordinator is offline and resumes on recovery', async slot => {
    fs.writeFileSync(file, JSON.stringify({ ...initial, [`${slot}ExpiresAt`]: Date.now() + 60_000 }));
    coordinate = () => { throw new Error('Example offline'); };
    const tp = provider();
    expect(await acquire(tp, slot)).toBe(initial[`${slot}Token`]);
    expect(slackBodies).toHaveLength(0);
    coordinate = request => request.op === 'beforeRefresh' ? reply(permission(request)) : reply('published');
    expect(await acquire(tp, slot)).toBe(rotated.access_token);
    expect(requests[0].grant!.opId).toBe(requests[1].grant!.opId);
    expect(slackBodies).toHaveLength(1);
  });

  it('publishes a pending admission abort before obtaining a new operation ID', async () => {
    coordinate = request => {
      if (requests.length === 1) return reply({ kind: 'wait', publication: { ...permit(request), outcome: { kind: 'not_dispatched' } } });
      if (request.op === 'publishRefresh') return reply(requests.length === 2 ? 'wait' : 'published');
      return reply(permission(request));
    };
    const tp = provider();
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'REFRESH_TRANSIENT' });
    expect(slackBodies).toHaveLength(0);
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh', 'beforeRefresh', 'publishRefresh']);
    expect(requests[1].publication).toEqual(requests[2].publication);
    expect(requests[3].grant!.opId).not.toBe(requests[0].grant!.opId);
    expect(slackBodies).toHaveLength(1);
  });

  it.each([
    { name: 'network', response: () => { throw new Error('Example dispatched connection loss'); }, outcome: 'uncertain', code: 'REFRESH_TRANSIENT' },
    { name: 'server error', response: () => new Response('', { status: 503 }), outcome: 'uncertain', code: 'REFRESH_TRANSIENT' },
    { name: 'non-JSON', response: () => new Response('{'), outcome: 'uncertain', code: 'REFRESH_MALFORMED_RESPONSE' },
    { name: 'invalid tokens', response: () => Response.json({ ok: true, access_token: 7 }), outcome: 'uncertain', code: 'REFRESH_MALFORMED_RESPONSE' },
    { name: 'missing rotation', response: () => Response.json({ ok: true, access_token: 'example-access' }), outcome: 'uncertain', code: 'REFRESH_MALFORMED_RESPONSE' },
    { name: 'missing access', response: () => Response.json({ ok: true }), outcome: 'uncertain', code: 'REFRESH_MALFORMED_RESPONSE' },
    { name: 'rate limit', response: () => new Response('', { status: 429 }), outcome: 'not_dispatched', code: 'REFRESH_RATE_LIMITED' },
    { name: 'HTTP refusal', response: () => new Response('', { status: 400 }), outcome: 'not_dispatched', code: 'REFRESH_TRANSIENT' },
    { name: 'HTTP auth rejection', response: () => Response.json({ ok: false, error: 'invalid_grant' }, { status: 400 }), outcome: 'rejected', code: 'REFRESH_AUTH_REJECTED' },
    ...SLACK_REFRESH_AUTH_REJECTED_ERRORS.map(error => ({ name: error, response: () => Response.json({ ok: false, error }), outcome: 'rejected', code: 'REFRESH_AUTH_REJECTED' })),
  ])('publishes $outcome for $name', async ({ response, outcome, code }) => {
    slack = response;
    await expect(provider().getBotToken()).rejects.toMatchObject({ code });
    expect(requests[1].publication!.outcome).toEqual({ kind: outcome });
    expect(disk()).toEqual(initial);
  });

  it('publishes not_dispatched when client credentials are unavailable', async () => {
    fs.writeFileSync(file, JSON.stringify({ ...initial, appKind: 'own' }));
    await expect(provider().getBotToken()).rejects.toMatchObject({ code: 'REFRESH_NO_CLIENT_CREDENTIALS' });
    expect(requests[1].publication!.outcome).toEqual({ kind: 'not_dispatched' });
    expect(slackBodies).toHaveLength(0);
  });

  it.each(['current', 'permit'] as const)('preserves disconnect guards during %s admission', async kind => {
    coordinate = request => {
      if (request.op === 'publishRefresh') return reply('published');
      fs.unlinkSync(file);
      return reply(kind === 'current' ? { kind, tokens: fresh } : permission(request));
    };
    await expect(provider().getBotToken()).rejects.toMatchObject({ code: kind === 'current' ? 'NO_TOKEN' : 'REFRESH_TRANSIENT' });
    expect(fs.existsSync(file)).toBe(false);
    expect(slackBodies).toHaveLength(0);
    if (kind === 'permit') expect(requests[1].publication!.outcome).toEqual({ kind: 'not_dispatched' });
  });

  it('retains a successful rotation until persistence recovers, then publishes once', async () => {
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw new Error('Example disk error'); });
    const tp = provider();
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: 'TOKEN_PERSIST_FAILED' });
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh']);
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    await vi.waitFor(() => expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh']));
    expect(disk().botToken).toBe(rotated.access_token);
    expect(slackBodies).toHaveLength(1);
  });

  it.each(slots.flatMap(slot => ['removed', 'replaced'].map(change => ({ slot, change }))))(
    'does not resurrect a $slot grant $change during Slack dispatch', async ({ slot, change }) => {
      const replacement = { ...initial, botToken: 'example-reconnected-bot', userToken: 'example-reconnected-user',
        botRefreshToken: '', userRefreshToken: '' };
      slack = () => {
        if (change === 'removed') fs.unlinkSync(file);
        else fs.writeFileSync(file, JSON.stringify(replacement));
        return Response.json(rotated);
      };
      const attempt = acquire(provider(), slot);
      if (change === 'removed') {
        await expect(attempt).rejects.toMatchObject({ code: 'NO_TOKEN' });
        expect(fs.existsSync(file)).toBe(false);
      } else {
        expect(await attempt).toBe(replacement[`${slot}Token`]);
        expect(disk()).toEqual(replacement);
      }
      expect(requests[1].publication!.outcome).toEqual({ kind: 'uncertain' });
      expect(slackBodies).toHaveLength(1);
    });

  it.each(['conflict', 'invalid', 'needs_re_sign_in'] as const)('stops retrying a publication after %s', async result => {
    coordinate = request => request.op === 'beforeRefresh' ? reply(permission(request)) : reply(result);
    const tp = provider();
    await expect(tp.getBotToken()).rejects.toMatchObject({ code: result === 'needs_re_sign_in' ? 'REFRESH_AUTH_REJECTED' : 'REFRESH_TRANSIENT' });
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh']);
  });

  it.each(['conflict', 'invalid', 'needs_re_sign_in'] as const)('logs background %s without delaying a valid token', async result => {
    let publications = 0;
    coordinate = request => {
      if (request.op === 'beforeRefresh') return reply(permission(request));
      if (++publications === 1) throw new Error('Example lost publication');
      return reply(result);
    };
    const tp = provider();
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('[slack-mcp] bot renewal publication retry failed.'));
    expect(await tp.getBotToken()).toBe(rotated.access_token);
    expect(publications).toBe(2);
    expect(slackBodies).toHaveLength(1);
  });

  it('keeps bot and user operations distinct while refreshing concurrently', async () => {
    const tp = provider();
    await Promise.all([tp.getBotToken(), tp.getUserToken()]);
    const admissions = requests.filter(r => r.op === 'beforeRefresh');
    expect(admissions.map(r => r.grant!.identity.relativePath).sort()).toEqual(['workspaces/T123.json#bot', 'workspaces/T123.json#user']);
    expect(admissions[0].grant!.opId).not.toBe(admissions[1].grant!.opId);
    expect(disk()).toMatchObject({ botToken: rotated.access_token, userToken: rotated.access_token, hostExtension: initial.hostExtension });
  });

  it('does not make a healthy bot wait on the user grant publication', async () => {
    fs.writeFileSync(file, JSON.stringify({ ...initial, botExpiresAt: Date.now() + 43_200_000 }));
    slack = () => Response.json({ ok: false, error: 'invalid_grant' });
    coordinate = request => request.op === 'beforeRefresh' ? reply(permission(request)) : reply('wait');
    const tp = provider();
    await expect(tp.getUserToken()).rejects.toMatchObject({ code: 'REFRESH_AUTH_REJECTED' });
    coordinate = () => reply('needs_re_sign_in');
    expect(await tp.getBotToken()).toBe(initial.botToken);
    expect(requests.map(r => r.op)).toEqual(['beforeRefresh', 'publishRefresh']);
    await expect(tp.getUserToken()).rejects.toMatchObject({ code: 'REFRESH_AUTH_REJECTED' });
  });

  it('leaves the refresh-disable switch in control even with a coordinator', async () => {
    vi.stubEnv('SLACK_DISABLE_REFRESH', '1');
    await expect(provider().getBotToken()).rejects.toMatchObject({ code: 'TOKEN_EXPIRED_REFRESH_DISABLED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
