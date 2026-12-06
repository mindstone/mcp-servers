import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salesforce-standalone-oauth-'));
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'client');
  vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
  vi.stubEnv('SALESFORCE_OAUTH_PORT', '0');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function start() {
  const logged = Promise.withResolvers<string>();
  vi.spyOn(console, 'error').mockImplementation(message => {
    const url = String(message).split('\n').at(-1);
    if (url?.startsWith('https://')) logged.resolve(url);
  });
  const auth = await import('../src/auth.js');
  const flow = auth.startStandaloneOAuth();
  const authorization = new URL(await logged.promise);
  const callback = new URL(authorization.searchParams.get('redirect_uri')!);
  callback.hostname = '127.0.0.1';
  return { callback, flow, state: authorization.searchParams.get('state')! };
}

function requestCallback(url: URL): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    http.get(url, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    }).on('error', reject);
  });
}

it('checks callback state before processing an OAuth error', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { callback, flow } = await start();
  callback.search = new URLSearchParams({ error: 'access_denied', state: 'wrong-state' }).toString();
  expect(await requestCallback(callback)).toBe(400);
  await expect(flow).resolves.toMatchObject({ success: false, error: expect.stringContaining('state mismatch') });
  expect(fetch).not.toHaveBeenCalled();
});

it('aborts the exchange on timeout and ignores a late token response', async () => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const exchange = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => {
    started.resolve(options.signal ?? undefined);
    return exchange.promise;
  }));
  const { callback, flow, state } = await start();
  callback.search = new URLSearchParams({ code: 'fixture-code', state }).toString();
  const request = requestCallback(callback);
  const signal = await started.promise;
  await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
  await expect(flow).resolves.toMatchObject({ success: false, error: expect.stringContaining('timed out') });
  exchange.resolve(Response.json({
    access_token: 'fixture-access', refresh_token: 'fixture-refresh',
    instance_url: 'https://acme.salesforce.com', id: 'https://login.salesforce.com/id/org/user',
  }));
  await request;
  expect(fs.readdirSync(directory)).toEqual([]);
  expect(signal?.aborted).toBe(true);
});
