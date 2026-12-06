import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
let directory: string;
let tokenPath: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zendesk-retirement-'));
  const bridge = new FakeBridge(directory);
  vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', bridge.statePath);
  vi.stubEnv('ZENDESK_CONFIG_PATH', directory);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tokenPath = path.join(directory, 'credentials/acme.token.json');
  fs.mkdirSync(path.dirname(tokenPath));
  fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', client_id: 'fixture-client', expires_at: 1 }));
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({ accounts: [{ subdomain: 'acme', clientId: 'fixture-client' }] }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); fs.rmSync(directory, { recursive: true, force: true }); });
it('retires through the configured coordinator before deleting files or changing membership', async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    expect(_url).toContain('/bundled/zendesk/remove-account');
    expect(JSON.parse(String(init?.body))).toEqual({ subdomain: 'acme' });
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  vi.stubGlobal('fetch', fetch);
  const auth = await import('../src/auth.js');
  const before = fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8');
  const pending = auth.removeAccount('acme');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fs.existsSync(tokenPath)).toBe(true);
  expect(fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8')).toBe(before);
  finish(json({ success: true, result: 'published' }));
  await pending;
  expect(fs.existsSync(tokenPath)).toBe(false);
});
it('a refused retirement leaves the credential and membership intact', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ success: false })));
  const auth = await import('../src/auth.js');
  const before = fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8');
  await expect(auth.removeAccount('acme')).rejects.toThrow('Could not disconnect');
  expect(fs.existsSync(tokenPath)).toBe(true);
  expect(fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8')).toBe(before);
});

it.each(['Not Found', 'Unknown op', 'Unsupported identity'])('an older host answering %s permits local removal', async error => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ success: false, error })));
  const auth = await import('../src/auth.js');
  await auth.removeAccount('acme');
  expect(fs.existsSync(tokenPath)).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8')).accounts).toEqual([]);
});
