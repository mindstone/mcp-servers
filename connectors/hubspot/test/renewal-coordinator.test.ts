import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

async function prepare(directory: string) {
  testing.vi.stubEnv('HUBSPOT_CONFIG_DIR', directory);
  testing.vi.stubEnv('HUBSPOT_CLIENT_ID', 'client');
  testing.vi.stubEnv('HUBSPOT_CLIENT_SECRET', 'fixture');
  testing.vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '0');
  const { getAccountManager } = await import('../src/modules/accounts/manager.js');
  const { refreshTokenForAccount } = await import('../src/modules/accounts/oauth.js');
  const token = { access_token: 'old-access', refresh_token: 'old-refresh', expires_at: 1,
    user: 'jane@example.com', hub_id: 1, schemaVersion: 1 };
  const manager = getAccountManager();
  await manager.saveToken('jane@example.com', token);
  const tokenPath = manager.getTokenPathForEmail('jane@example.com');
  return {
    identity: { provider: 'hubspot', relativePath: `credentials/${path.basename(tokenPath)}` },
    refresh: () => refreshTokenForAccount('jane@example.com', token),
    saved: () => {
      const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      return { accessToken: saved.access_token, refreshToken: saved.refresh_token };
    },
    providerUrl: 'https://api.hubapi.com/oauth/v1/token',
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
}

renewalContractTests(testing, prepare);

testing.it.each(['unset', 'permit', 'legacy'])('the refresh-disable flag is honoured on the direct and legacy routes (%s)', async mode => {
  const coordinated = mode !== 'unset';
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-disable-renewal-'));
  try {
    const bridge = new FakeBridge(directory);
    testing.vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', coordinated ? bridge.statePath : '');
    bridge.admission = mode === 'legacy' ? 'legacy' : 'permit';
    const fixture = await prepare(directory);
    testing.vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '1');
    testing.vi.stubEnv('HUBSPOT_ALLOW_CLOUD_REFRESH', '0');
    let spends = 0;
    testing.vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      spends++;
      return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'bearer' });
    });
    const result = await fixture.refresh();
    testing.expect(result.status).toBe(mode === 'permit' ? 'ok' : 'auth_required');
    if (mode !== 'permit') testing.expect(result).toMatchObject({ reason: 'refresh_disabled' });
    testing.expect(spends).toBe(mode === 'permit' ? 1 : 0);
    testing.expect(bridge.calls.some(call => call.op === 'publishRefresh')).toBe(mode === 'permit');
  } finally {
    testing.vi.unstubAllGlobals();
    testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
