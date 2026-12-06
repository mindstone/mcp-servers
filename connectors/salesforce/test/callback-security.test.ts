import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(['provider-error', 'state-mismatch', 'success'])('callback responses prevent caching and referrer sharing (%s)', async mode => {
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salesforce-callback-security-'));
  try {
    vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
    vi.stubEnv('SALESFORCE_CLIENT_ID', 'client'); vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
    vi.stubEnv('SALESFORCE_OAUTH_PORT', '0');
    let authorizeUrl: URL | undefined;
    vi.spyOn(console, 'error').mockImplementation(message => {
      const url = String(message).split('\n')[1];
      if (url) authorizeUrl = new URL(url);
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ access_token: 'fresh-access',
      refresh_token: 'fresh-refresh', instance_url: 'https://acme.salesforce.com', id: 'https://login.salesforce.com/id/org/user' })));
    const auth = await import('../src/auth.js');
    const pending = auth.startStandaloneOAuth();
    await vi.waitFor(() => expect(authorizeUrl).toBeDefined());
    const target = new URL(authorizeUrl!.searchParams.get('redirect_uri')!);
    target.hostname = '127.0.0.1';
    target.search = new URLSearchParams(mode === 'provider-error' ? { error: 'access_denied' }
      : { code: 'fixture-code', state: mode === 'state-mismatch' ? 'wrong' : authorizeUrl!.searchParams.get('state')! }).toString();
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(target, res => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect((await pending).success).toBe(mode === 'success');
    if (mode === 'success' && process.platform !== 'win32') {
      expect(fs.statSync(auth.getTokenPath('user')).mode & 0o777).toBe(0o600);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
