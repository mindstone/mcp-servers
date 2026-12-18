import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const EMAIL = 'user@example.com';
const FILE = 'user-example-com.token.json';
const future = () => Date.now() + 3600000;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
type Call = { op: string; grant?: { opId: string; identity: unknown; tokens: unknown }; publication?: { outcome: { kind: string } } };

describe('Google Workspace coordinated renewal (resolved SDK)', () => {
  let directory: string;
  let tokenPath: string;
  let calls: Call[];
  let providerCalls: number;
  let admission: (call: Call) => unknown;
  let publication: () => unknown;
  let provider: () => Response | Promise<Response>;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'google-renewal-'));
    const credentials = path.join(directory, 'GoogleWorkspace-user-example-com', 'credentials');
    fs.mkdirSync(credentials, { recursive: true });
    tokenPath = path.join(credentials, FILE);
    seed();
    const state = path.join(directory, 'coordinator.json');
    fs.writeFileSync(state, JSON.stringify({ port: 12345, token: 'test-secret' }));
    vi.stubEnv('CREDENTIALS_PATH', credentials);
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    vi.stubEnv('GOOGLE_WORKSPACE_RENEWAL_COORDINATOR_STATE', state);
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    calls = [];
    providerCalls = 0;
    admission = call => ({ kind: 'permit', permit: {
      grantId: 'grant', epoch: 'epoch', revision: 1, opId: call.grant!.opId,
    }, tokens: { refreshToken: 'permitted-refresh' } });
    publication = () => 'published';
    provider = () => response({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    mockFetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1:')) {
        expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
        const call = JSON.parse(String(init?.body)) as Call;
        calls.push(call);
        return response({ success: true, result: call.op === 'beforeRefresh' ? admission(call) : publication() });
      }
      expect(String(url)).toBe('https://oauth2.googleapis.com/token');
      providerCalls++;
      expect(calls.at(-1)?.op).toBe('beforeRefresh');
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('permitted-refresh');
      return provider();
    });
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function seed(expiry = Date.now() - 1000) {
    fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh',
      expiry_date: expiry, token_type: 'Bearer', scope: 'calendar' }));
  }

  async function setup() {
    const { TokenManager } = await import('../src/modules/accounts/token.js');
    const { GoogleOAuthClient } = await import('../src/modules/accounts/oauth.js');
    const oauth = new GoogleOAuthClient();
    const manager = new TokenManager(oauth);
    const token = await manager.loadToken(EMAIL);
    const client = await oauth.getAuthClient();
    client.setCredentials(token);
    return { manager, oauth, client, token };
  }

  it('intercepts an expired-token API call; only a permit can reach the token endpoint', async () => {
    const { client } = await setup();
    const api = vi.spyOn(client.transporter, 'request').mockImplementation(async options => {
      // The SDK transport must never send a token request itself, including retries.
      expect(String(options.url)).toBe('https://www.googleapis.com/calendar/v3/users/me/calendarList');
      expect(new Headers(options.headers).get('authorization')).toBe('Bearer fresh-access');
      return { data: { items: [] }, status: 200, statusText: 'OK', headers: new Headers(), config: options } as never;
    });
    await client.request({ url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList' });
    expect(api).toHaveBeenCalledOnce();
    expect(providerCalls).toBe(1);
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
    expect(calls[0].grant?.identity).toEqual({ provider: 'google-workspace',
      relativePath: `GoogleWorkspace-user-example-com/credentials/${FILE}` });
    expect(calls[1].publication?.outcome).toMatchObject({ kind: 'success', tokens: {
      accessToken: 'fresh-access', refreshToken: 'rotated-refresh',
    } });
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toMatchObject({ access_token: 'fresh-access',
      refresh_token: 'rotated-refresh', scope: 'calendar' });
    expect(client.credentials.refresh_token).toBe('rotated-refresh');
  });

  it('takes and saves current tokens without provider dispatch', async () => {
    admission = () => ({ kind: 'current', tokens: { accessToken: 'current-access', refreshToken: 'current-refresh', expiresAt: future() } });
    const { manager } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ valid: true, token: { access_token: 'current-access' } });
    expect(providerCalls).toBe(0);
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token).toBe('current-refresh');
  });

  it.each(['wait', 'unreachable', 'malformed'])('%s waits without automatic SDK refresh or a reconnect verdict', async kind => {
    admission = () => {
      if (kind === 'unreachable') throw new Error('Coordinator unavailable');
      return kind === 'malformed' ? { kind: 'bad' } : { kind: 'wait' };
    };
    const { manager, client } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ valid: false, status: 'REFRESH_FAILED', canRetry: true });
    const sdkTransport = vi.spyOn(client.transporter, 'request');
    await expect(client.request({ url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList' })).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(sdkTransport).not.toHaveBeenCalled();
    expect(providerCalls).toBe(0);
  });

  it('uses a still-usable access token when admission waits', async () => {
    seed(Date.now() + 60000);
    admission = () => ({ kind: 'wait' });
    const { manager } = await setup();
    expect(await manager.autoRenewToken(EMAIL)).toMatchObject({ success: true, token: { access_token: 'old-access' } });
    expect(providerCalls).toBe(0);
  });

  it('routes needs_re_sign_in through the existing auth-required path', async () => {
    admission = () => ({ kind: 'needs_re_sign_in' });
    const { manager } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ valid: false, status: 'AUTH_REQUIRED' });
    expect(providerCalls).toBe(0);
  });

  it.each([['invalid_grant', 400, 'rejected'], ['server_error', 503, 'uncertain'],
    ['rate_limit', 429, 'not_dispatched'], ['invalid_client', 401, 'not_dispatched'],
    ['unauthorized_client', 400, 'not_dispatched'], ['malformed', 200, 'uncertain'], ['network', 0, 'uncertain']])(
    'publishes %s as %s/%s without an SDK retry under the permit', async (error, status, outcome) => {
      provider = () => {
        if (error === 'network') throw new Error('Network failed after dispatch');
        return response(error === 'malformed' ? {} : { error }, status as number);
      };
      const { oauth } = await setup();
      await expect(oauth.refreshToken('old-refresh')).rejects.toThrow();
      expect(providerCalls).toBe(1);
      expect(calls.at(-1)?.publication?.outcome.kind).toBe(outcome);
    });

  it('publishes not_dispatched when the account disappears after admission', async () => {
    const permit = admission;
    admission = call => { fs.unlinkSync(tokenPath); return permit(call); };
    const { oauth } = await setup();
    await expect(oauth.refreshToken('old-refresh')).rejects.toThrow();
    expect(providerCalls).toBe(0);
    expect(calls.at(-1)?.publication?.outcome.kind).toBe('not_dispatched');
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it('keeps the opId when the admission reply is lost', async () => {
    const permit = admission;
    let first = true;
    admission = call => {
      if (first) { first = false; throw new Error('Lost admission reply'); }
      return permit(call);
    };
    const { manager } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ valid: true });
    const requests = calls.filter(call => call.op === 'beforeRefresh');
    expect(requests).toHaveLength(2);
    expect(requests[0].grant?.opId).toBe(requests[1].grant?.opId);
    expect(providerCalls).toBe(1);
  });

  it('publishes the authority abort before starting a fresh operation', async () => {
    const permit = admission;
    let first = true;
    admission = call => {
      if (!first) return permit(call);
      first = false;
      return { kind: 'wait', publication: { ...(permit(call) as { permit: object }).permit,
        outcome: { kind: 'not_dispatched' } } };
    };
    const { manager } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ valid: true });
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh', 'beforeRefresh', 'publishRefresh']);
    expect(calls[0].grant?.opId).not.toBe(calls[2].grant?.opId);
    expect(calls[1].publication?.outcome.kind).toBe('not_dispatched');
    expect(providerCalls).toBe(1);
  });

  it('does not restore a token file deleted while the provider request was in flight', async () => {
    provider = () => {
      fs.unlinkSync(tokenPath);
      return response({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    };
    const { oauth } = await setup();
    await expect(oauth.refreshToken('old-refresh')).rejects.toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    expect(fs.existsSync(tokenPath)).toBe(false);
    expect(calls.at(-1)?.publication?.outcome.kind).toBe('uncertain');
  });

  it('replays a lost publication before another refresh; saves before publishing', async () => {
    let fail = true;
    publication = () => {
      expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token).toBe('fresh-access');
      if (fail) throw new Error('Lost publication reply');
      return 'published';
    };
    const { oauth } = await setup();
    await oauth.refreshToken('old-refresh');
    fail = false;
    await oauth.refreshToken('rotated-refresh');
    expect(providerCalls).toBe(1);
    expect(calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh', 'publishRefresh']);
    expect(calls[1].publication).toEqual(calls[2].publication);
  });

  it.each(['legacy', 'unconfigured'])('preserves the SDK refresh when %s', async mode => {
    if (mode === 'unconfigured') vi.stubEnv('GOOGLE_WORKSPACE_RENEWAL_COORDINATOR_STATE', '');
    else admission = () => ({ kind: 'legacy' });
    const { oauth, client } = await setup();
    // A refresh runs on a client of its own, so the transport is watched on every client.
    const transport = vi.spyOn(Object.getPrototypeOf(client.transporter), 'request').mockResolvedValue({
      data: { access_token: 'legacy-access', expiry_date: future() },
    } as never);
    expect(await oauth.refreshToken('old-refresh')).toMatchObject({ access_token: 'legacy-access' });
    expect(transport).toHaveBeenCalledOnce();
    expect(providerCalls).toBe(0);
    expect(calls.map(call => call.op)).toEqual(mode === 'legacy' ? ['beforeRefresh'] : []);
  });

  it('keeps the existing refresh-disable switch effective', async () => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '1');
    const { manager, client } = await setup();
    expect(await manager.validateToken(EMAIL)).toMatchObject({ status: 'AUTH_REQUIRED' });
    await expect(client.getAccessToken()).rejects.toThrow();
    expect(providerCalls).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
