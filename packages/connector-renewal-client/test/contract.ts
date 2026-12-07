import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as Vitest from 'vitest';
import { FakeBridge, json } from './fake-bridge.js';

type Fixture = {
  identity: unknown;
  refresh(): Promise<unknown>;
  directRefresh?(): Promise<unknown>;
  reportsTimeoutFailure?: boolean;
  saved(): { accessToken?: string; refreshToken?: string };
  providerUrl: string;
  requestRefreshToken(init?: RequestInit): string | null | undefined;
};
type TestApi = Pick<typeof Vitest, 'describe' | 'it' | 'expect' | 'beforeEach' | 'afterEach' | 'vi'>;

/** Every adapter is exercised through its actual refresh entrance with the same host contract. */
export function renewalContractTests(api: TestApi,
  prepare: (directory: string, bridge: FakeBridge) => Promise<Fixture>) {
  const { describe, it, expect, beforeEach, afterEach, vi } = api;
  describe('coordinated renewal contract', () => {
    let directory: string;
    let bridge: FakeBridge;
    let fixture: Fixture;
    let providerCalls: RequestInit[];
    let provider: (init?: RequestInit) => Promise<Response>;

    const start = async (coordinated = true) => {
      vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', coordinated ? bridge.statePath : '');
      vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
      fixture = await prepare(directory, bridge);
    };
    beforeEach(() => {
      vi.resetModules();
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-contract-'));
      bridge = new FakeBridge(directory);
      providerCalls = [];
      provider = async () => json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh',
        expires_in: 3600, token_type: 'bearer' });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).startsWith('http://127.0.0.1:')) return bridge.fetch(String(url), init);
        expect(String(url)).toBe(fixture.providerUrl);
        providerCalls.push(init ?? {});
        return provider(init);
      }));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it('unset env matches the direct path body, headers and result', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      await start(false);
      const unsetResult = await fixture.refresh();
      const unsetSaved = fixture.saved();
      expect(providerCalls).toHaveLength(1);
      expect(bridge.calls).toHaveLength(0);
      const unsetRequest = providerCalls[0];
      providerCalls = [];
      vi.resetModules();
      await start();
      bridge.admission = 'legacy';
      const directResult = await (fixture.directRefresh?.() ?? fixture.refresh());
      expect(providerCalls).toHaveLength(1);
      expect(providerCalls[0].body).toEqual(unsetRequest.body);
      expect(new Headers(providerCalls[0].headers)).toEqual(new Headers(unsetRequest.headers));
      expect(providerCalls[0].method).toEqual(unsetRequest.method);
      expect(directResult).toEqual(unsetResult);
      expect(fixture.saved()).toEqual(unsetSaved);
      expect(bridge.calls.map(call => call.op)).toEqual(fixture.directRefresh ? [] : ['beforeRefresh']);
    });
    it('spends the permitted token once and saves before publishing', async () => {
      await start();
      bridge.beforePublish = () => expect(fixture.saved()).toMatchObject({ refreshToken: 'rotated-refresh' });
      await fixture.refresh();
      expect(providerCalls).toHaveLength(1);
      expect(bridge.calls[0].grant?.identity).toEqual(fixture.identity);
      expect(fixture.requestRefreshToken(providerCalls[0])).toBe('permitted-refresh');
      expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
      expect(bridge.calls[1].publication?.outcome.kind).toBe('success');
    });
    it('parallel calls share one spend', async () => {
      await start();
      await Promise.all([fixture.refresh(), fixture.refresh()]);
      expect(providerCalls).toHaveLength(1);
      expect(bridge.calls.filter(call => call.op === 'publishRefresh')).toHaveLength(1);
    });
    it.each(['wait', 'unreachable'])('%s does not send a provider request', async mode => {
      await start();
      bridge.admission = mode;
      await expect(fixture.refresh()).rejects.toThrow(/renewal is temporarily unavailable/);
      expect(providerCalls).toHaveLength(0);
      expect(bridge.calls.some(call => call.op === 'publishRefresh')).toBe(false);
    });
    it('current saves without spending', async () => {
      await start();
      bridge.admission = 'current';
      await fixture.refresh();
      expect(providerCalls).toHaveLength(0);
      expect(fixture.saved()).toMatchObject({ refreshToken: 'current-refresh' });
    });
    it.each([
      [400, 'invalid_grant', 'rejected'], [401, 'invalid_grant', 'rejected'], [401, 'invalid_client', 'not_dispatched'],
      [429, 'rate_limited', 'uncertain'], [503, 'server_error', 'uncertain'], [408, 'invalid_grant', 'uncertain'],
      [429, 'invalid_grant', 'uncertain'], [503, 'invalid_grant', 'uncertain'],
    ])('HTTP %i / %s publishes %s', async (status, error, outcome) => {
      await start();
      provider = async () => json({ error }, status);
      await fixture.refresh().catch(() => undefined);
      expect(providerCalls).toHaveLength(1);
      expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe(outcome);
    });
    it('legacy follows the old provider path', async () => {
      await start();
      bridge.admission = 'legacy';
      await fixture.refresh();
      expect(providerCalls).toHaveLength(1);
      expect(fixture.requestRefreshToken(providerCalls[0])).toBe('old-refresh');
      expect(bridge.calls.some(call => call.op === 'publishRefresh')).toBe(false);
    });
    it.each(['request', 'body', 'error body'])('the real abort bound covers the %s; timeout publishes uncertain', async phase => {
      await start();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
        if (ms === 35_000) return timeout(ms); // bridge request
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(30_000);
        return timeout(15);
      });
      let aborted = false;
      provider = async init => {
        const signal = init!.signal!;
        const pending = new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        });
        if (phase === 'request') return pending;
        const response = json({}, phase === 'error body' ? 400 : 200);
        response.json = () => pending;
        response.text = () => pending;
        return response;
      };
      const result = await fixture.refresh().catch(() => undefined);
      if (fixture.reportsTimeoutFailure) expect(result).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
      expect(aborted).toBe(true);
      expect(providerCalls).toHaveLength(1);
      expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('uncertain');
    });
  });
}
