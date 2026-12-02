import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider, MicrosoftRefreshDisabledError } from '../src/tokenProvider.js';
import { detectAuthRequiredReason } from '../src/types.js';

const EMAIL = 'user@example.com';
const future = () => Date.now() + 3600000;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
type Call = { op: string; grant?: { opId: string; identity: unknown }; publication?: { outcome: { kind: string } } };

describe('shared Microsoft coordinated renewal', () => {
  let directory: string;
  let tokenPath: string;
  let calls: Call[];
  let providerCalls: number;
  let admission: (call: Call) => unknown;
  let publication: () => unknown;
  let provider: () => Response | Promise<Response>;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'microsoft-renewal-'));
    fs.mkdirSync(path.join(directory, 'credentials'));
    tokenPath = path.join(directory, 'credentials', 'user-example-com.token.json');
    seed();
    const state = path.join(directory, 'coordinator.json');
    fs.writeFileSync(state, JSON.stringify({ port: 12345, token: 'test-secret' }));
    vi.stubEnv('MICROSOFT_RENEWAL_COORDINATOR_STATE', state);
    vi.stubEnv('MICROSOFT_DISABLE_REFRESH', '0');
    calls = [];
    providerCalls = 0;
    admission = call => ({ kind: 'permit', permit: {
      grantId: 'grant', epoch: 'epoch', revision: 1, opId: call.grant!.opId,
    }, tokens: { refreshToken: 'permitted-refresh' } });
    publication = () => 'published';
    provider = () => response({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1:')) {
        expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
        const call = JSON.parse(String(init?.body)) as Call;
        calls.push(call);
        return response({ success: true, result: call.op === 'beforeRefresh' ? admission(call) : publication() });
      }
      expect(url).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token');
      providerCalls++;
      return provider();
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function seed(expiry = Date.now() - 1000) {
    fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh',
      expires_at: expiry, token_type: 'Bearer', scope: 'Mail.Read offline_access' }));
  }
  const setup = () => new TokenProvider(directory, 'test-client', EMAIL);

  it('uses the permitted refresh token; persists before success publication', async () => {
    publication = () => {
      expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toMatchObject({
        access_token: 'fresh-access', refresh_token: 'rotated-refresh',
      });
      return 'published';
    };
    expect(await setup().getAccessToken()).toBe('fresh-access');
    expect(providerCalls).toBe(1);
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
    expect(calls[0].grant?.identity).toEqual({ provider: 'microsoft', relativePath: 'credentials/user-example-com.token.json' });
    expect(calls[1].publication?.outcome).toMatchObject({ kind: 'success', tokens: { refreshToken: 'rotated-refresh' } });
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).startsWith('https:'))!;
    expect(new URLSearchParams(String(request[1]?.body)).get('refresh_token')).toBe('permitted-refresh');
  });

  it('keeps the permitted refresh token when Microsoft omits a replacement', async () => {
    provider = () => response({ access_token: 'fresh-access', expires_in: 3600 });
    await setup().getAccessToken();
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('permitted-refresh');
  });

  it('adopts and saves current tokens without provider dispatch', async () => {
    admission = () => ({ kind: 'current', tokens: { accessToken: 'current-access', refreshToken: 'current-refresh', expiresAt: future() } });
    expect(await setup().getAccessToken()).toBe('current-access');
    expect(providerCalls).toBe(0);
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('current-refresh');
  });

  it.each(['wait', 'unreachable', 'malformed'])('%s remains transient and never refreshes alone', async kind => {
    admission = () => {
      if (kind === 'unreachable') throw new Error('Coordinator unavailable');
      return kind === 'malformed' ? { kind: 'bad' } : { kind: 'wait' };
    };
    const error = await setup().getAccessToken().catch((err: Error) => err);
    expect(error).toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(detectAuthRequiredReason(error)).toBeNull();
    expect(String(error)).not.toMatch(/reconnect|expired/i);
    expect(providerCalls).toBe(0);
  });

  it('uses the access token if it is still usable during a wait', async () => {
    seed(Date.now() + 60000);
    admission = () => ({ kind: 'wait' });
    expect(await setup().getAccessToken()).toBe('old-access');
    expect(providerCalls).toBe(0);
  });

  it('needs_re_sign_in takes the existing auth-rejected path', async () => {
    admission = () => ({ kind: 'needs_re_sign_in' });
    await expect(setup().getAccessToken()).rejects.toThrow(/reconnect/);
    expect(providerCalls).toBe(0);
  });

  it.each([['invalid_grant', 400, 'rejected'], ['interaction_required', 400, 'rejected'], ['server_error', 503, 'uncertain'],
    ['rate_limit', 429, 'not_dispatched'], ['invalid_client', 401, 'not_dispatched'],
    ['unauthorized_client', 400, 'not_dispatched'], ['malformed', 200, 'uncertain'], ['network', 0, 'uncertain']])(
    'publishes %s as %s/%s', async (error, status, outcome) => {
      provider = () => {
        if (error === 'network') throw new Error('Network failed after dispatch');
        return response(error === 'malformed' ? {} : { error }, status as number);
      };
      const result = await setup().getAccessToken().catch((err: Error) => err);
      expect(result).toBeInstanceOf(Error);
      expect(providerCalls).toBe(1);
      expect(calls.at(-1)?.publication?.outcome.kind).toBe(outcome);
      if (outcome !== 'rejected') expect(detectAuthRequiredReason(result)).toBeNull();
    });

  it('publishes not_dispatched when the file disappears after admission', async () => {
    const permit = admission;
    admission = call => { fs.unlinkSync(tokenPath); return permit(call); };
    await expect(setup().getAccessToken()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(providerCalls).toBe(0);
    expect(calls.at(-1)?.publication?.outcome.kind).toBe('not_dispatched');
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it('retries lost admission with the same opId', async () => {
    let first = true;
    const permit = admission;
    admission = call => {
      if (first) { first = false; throw new Error('Lost admission reply'); }
      return permit(call);
    };
    const tokens = setup();
    await expect(tokens.getAccessToken()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(await tokens.getAccessToken()).toBe('fresh-access');
    expect(calls[0].grant?.opId).toBe(calls[1].grant?.opId);
    expect(providerCalls).toBe(1);
  });

  it('publishes an owed abort before a fresh admission with a new opId', async () => {
    let first = true;
    const permit = admission;
    admission = call => {
      if (!first) return permit(call);
      first = false;
      return { kind: 'wait', publication: { ...(permit(call) as { permit: object }).permit,
        outcome: { kind: 'not_dispatched' } } };
    };
    const tokens = setup();
    await expect(tokens.getAccessToken()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(await tokens.getAccessToken()).toBe('fresh-access');
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh', 'beforeRefresh', 'publishRefresh']);
    expect(calls[0].grant?.opId).not.toBe(calls[2].grant?.opId);
    expect(calls[1].publication?.outcome.kind).toBe('not_dispatched');
  });

  it('does not restore a token file deleted during the provider request', async () => {
    provider = () => {
      fs.unlinkSync(tokenPath);
      return response({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    };
    await expect(setup().getAccessToken()).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(fs.existsSync(tokenPath)).toBe(false);
    expect(calls.at(-1)?.publication?.outcome.kind).toBe('uncertain');
  });

  it('keeps the legacy refresh failure behaviour when the coordinator says legacy', async () => {
    admission = () => ({ kind: 'legacy' });
    provider = () => response({ error: 'server_error' }, 503);
    await expect(setup().getAccessToken()).rejects.toThrow(/reconnect/);
  });

  it('publishes a pending outcome before a new attempt after a lost reply', async () => {
    provider = () => response({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 60 });
    let first = true;
    publication = () => {
      if (first) { first = false; throw new Error('Lost publication reply'); }
      return 'published';
    };
    const tokens = setup();
    expect(await tokens.getAccessToken()).toBe('fresh-access');
    expect(await tokens.getAccessToken()).toBe('fresh-access');
    expect(providerCalls).toBe(1);
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh']);
    expect(calls[1].publication).toEqual(calls[2].publication);
  });

  it.each(['legacy', 'unconfigured'])('preserves direct refresh when %s', async mode => {
    if (mode === 'unconfigured') vi.stubEnv('MICROSOFT_RENEWAL_COORDINATOR_STATE', '');
    else admission = () => ({ kind: 'legacy' });
    expect(await setup().getAccessToken()).toBe('fresh-access');
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).startsWith('https:'))!;
    expect(new URLSearchParams(String(request[1]?.body)).get('refresh_token')).toBe('old-refresh');
    expect(calls.map(call => call.op)).toEqual(mode === 'legacy' ? ['beforeRefresh'] : []);
  });

  it('single-flights concurrent calls through one permit', async () => {
    const tokens = setup();
    expect(await Promise.all([tokens.getAccessToken(), tokens.getAccessToken()])).toEqual(['fresh-access', 'fresh-access']);
    expect(providerCalls).toBe(1);
  });

  it('preserves MicrosoftRefreshDisabledError and reason', async () => {
    vi.stubEnv('MICROSOFT_DISABLE_REFRESH', '1');
    await expect(setup().getAccessToken()).rejects.toBeInstanceOf(MicrosoftRefreshDisabledError);
    await expect(setup().getAccessToken()).rejects.toMatchObject({ reason: 'token_expired' });
    expect(providerCalls).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
