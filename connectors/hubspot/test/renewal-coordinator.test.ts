import * as testing from 'vitest';
import { renewalContractTests } from '../../../packages/connector-renewal-client/test/contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

async function prepare(directory: string, expiresAt = 1) {
  testing.vi.stubEnv('HUBSPOT_CONFIG_DIR', directory);
  testing.vi.stubEnv('HUBSPOT_CLIENT_ID', 'client');
  testing.vi.stubEnv('HUBSPOT_CLIENT_SECRET', 'fixture');
  testing.vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '0');
  const { getAccountManager } = await import('../src/modules/accounts/manager.js');
  const { refreshTokenForAccount } = await import('../src/modules/accounts/oauth.js');
  const token = { access_token: 'old-access', refresh_token: 'old-refresh', expires_at: expiresAt,
    user: 'jane@example.com', hub_id: 1, schemaVersion: 1 };
  const manager = getAccountManager();
  await manager.saveToken('jane@example.com', token);
  const tokenPath = manager.getTokenPathForEmail('jane@example.com');
  return {
    identity: { provider: 'hubspot', relativePath: `credentials/${path.basename(tokenPath)}` },
    refresh: (getRejectedAccessToken?: () => string | undefined) =>
      refreshTokenForAccount('jane@example.com', token, { getRejectedAccessToken }),
    saved: () => {
      const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      return { accessToken: saved.access_token, refreshToken: saved.refresh_token };
    },
    providerUrl: 'https://api.hubapi.com/oauth/v1/token',
    requestRefreshToken: init => new URLSearchParams(String(init?.body)).get('refresh_token'),
  };
}

renewalContractTests(testing, directory => prepare(directory));

testing.it.each(['unset', 'permit', 'legacy'])('the refresh-disable flag is honoured on the direct and legacy routes (%s)', async mode => {
  const coordinated = mode !== 'unset';
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-disable-renewal-'));
  try {
    const bridge = new FakeBridge(directory);
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', coordinated ? bridge.statePath : '');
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

testing.it.each(['', 'permit', 'legacy', 'partial'])('a failed save keeps the rotated token for retry (%s)', async mode => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-save-renewal-'));
  try {
    const bridge = new FakeBridge(directory);
    bridge.admission = mode === 'partial' ? 'permit' : mode;
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
    testing.vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', 'jane@example.com');
    const fixture = await prepare(directory);
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const manager = getAccountManager();
    const persist = manager.saveToken.bind(manager);
    testing.vi.spyOn(manager, 'saveToken').mockImplementationOnce(async (...args) => {
      if (mode === 'partial') await persist(...args);
      throw Object.assign(new Error('fixture save failure'), { code: 'EIO' });
    });
    let spends = 0;
    testing.vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      spends++;
      return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'bearer' });
    });
    await testing.expect(fixture.refresh()).rejects.toThrow();
    testing.expect(bridge.calls.filter(call => call.op === 'publishRefresh')).toHaveLength(0);
    if (mode === 'partial') {
      testing.expect(fixture.saved().refreshToken).toBe('rotated-refresh');
      const { getHubSpotClientAsync } = await import('../src/api/hubspot-client.js');
      await testing.expect(getHubSpotClientAsync()).resolves.toMatchObject({ tokenCacheKey: 'fresh-access' });
    } else {
      const { refreshTokenForAccount } = await import('../src/modules/accounts/oauth.js');
      await refreshTokenForAccount('jane@example.com', { access_token: 'fresh-access', refresh_token: 'rotated-refresh',
        expires_at: Date.now() + 3600000, schemaVersion: 1 });
    }
    testing.expect(bridge.calls.filter(call => call.op === 'publishRefresh'))
      .toHaveLength(bridge.admission === 'permit' ? 1 : 0);
    testing.expect(fixture.saved().refreshToken).toBe('rotated-refresh');
    testing.expect(spends).toBe(1);
  } finally {
    testing.vi.restoreAllMocks(); testing.vi.unstubAllGlobals(); testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.each(['', 'legacy'])('a rejected token is remembered (%s)', async mode => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-rejected-renewal-'));
  try {
    const bridge = new FakeBridge(directory); bridge.admission = mode;
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
    const fixture = await prepare(directory);
    let spends = 0;
    testing.vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      spends++; return json({ error: 'invalid_grant' }, 400);
    });
    await testing.expect(fixture.refresh()).resolves.toMatchObject({ status: 'auth_required' });
    await testing.expect(fixture.refresh()).resolves.toMatchObject({ status: 'auth_required' });
    testing.expect(spends).toBe(1);
  } finally {
    testing.vi.unstubAllGlobals(); testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it('the refresh lock orders an interactive sign-in after the in-flight save', async () => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-sign-in-renewal-'));
  try {
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    const fixture = await prepare(directory);
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    let signIn: Promise<void> | undefined;
    testing.vi.stubGlobal('fetch', async () => {
      signIn = getAccountManager().saveToken('jane@example.com', { access_token: 'replacement-access',
        refresh_token: 'replacement-refresh', expires_at: Date.now() + 3600000, schemaVersion: 1 });
      return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'bearer' });
    });
    await fixture.refresh(); await signIn;
    testing.expect(fixture.saved().refreshToken).toBe('replacement-refresh');
    // A caller holding the old token after sign-in adopts the new one under the lock.
    await fixture.refresh();
    testing.expect(fixture.saved().refreshToken).toBe('replacement-refresh');
  } finally {
    testing.vi.unstubAllGlobals(); testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.each(['', 'permit', 'legacy'])('a refresh never overwrites a file replaced during its provider request (%s)', async mode => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-replaced-renewal-'));
  try {
    const bridge = new FakeBridge(directory); bridge.admission = mode;
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
    const fixture = await prepare(directory);
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const tokenPath = getAccountManager().getTokenPathForEmail('jane@example.com');
    testing.vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'replacement-access', refresh_token: 'replacement-refresh',
        expires_at: Date.now() + 3600000, schemaVersion: 1 }));
      return json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600, token_type: 'bearer' });
    });
    await testing.expect(fixture.refresh()).rejects.toThrow();
    testing.expect(fixture.saved().refreshToken).toBe('replacement-refresh');
  } finally {
    testing.vi.unstubAllGlobals(); testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it('two calls preserve reconnect guidance after one rejection without a coordinator', async () => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-rejected-guidance-'));
  try {
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    await prepare(directory);
    testing.vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', 'jane@example.com');
    const provider = testing.vi.fn(async () => json({ error: 'invalid_grant' }, 400));
    testing.vi.stubGlobal('fetch', provider);
    const { getHubSpotClientAsync } = await import('../src/api/hubspot-client.js');
    const { parseHubSpotError } = await import('../src/utils/error-parser.js');
    for (let call = 0; call < 2; call++) {
      const error = await getHubSpotClientAsync('jane@example.com').catch(error => error);
      testing.expect(parseHubSpotError(error, { operation: 'test' })).toMatchObject({
        status: 'auth_required', user_action: { id: 'hubspot.connect_account' },
        agent_action: { instruction: 'Tell the user that HubSpot needs reauthentication. The host will open the OAuth flow in their browser; once complete, retry the original request.' },
        setupToolName: 'authenticate_hubspot_account',
      });
    }
    testing.expect(provider).toHaveBeenCalledTimes(1);
  } finally {
    testing.vi.restoreAllMocks(); testing.vi.unstubAllGlobals(); testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.each(['permit', 'standalone', 'overlap'])('replaces a rejected access token (%s)', async mode => {
  const { expect, vi } = testing;
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-renewal-401-'));
  try {
    const bridge = new FakeBridge(directory);
    bridge.currentUntilRejected = true;
    bridge.current.accessToken = 'old-access';
    bridge.current.refreshToken = 'old-refresh';
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode === 'standalone' ? '' : bridge.statePath);
    vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', 'jane@example.com');
    const fixture = await prepare(directory, Date.now() + 3600000);
    fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({
      accounts: [{ email: 'jane@example.com', hubId: 1 }],
    }));
    let releaseApi!: () => void;
    let notifyApi!: () => void;
    const rejectedApi = new Promise<void>(resolve => { releaseApi = resolve; });
    const apiStarted = new Promise<void>(resolve => { notifyApi = resolve; });
    let spends = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (url === fixture.providerUrl) {
        spends++;
        return json({ access_token: 'fresh-access', refresh_token: 'old-refresh', expires_in: 3600, token_type: 'bearer' });
      }
      if (new Headers(init?.headers).get('authorization') === 'Bearer fresh-access') return json({ results: [] });
      notifyApi();
      if (mode === 'overlap') await rejectedApi;
      return json({}, 401);
    });
    const { getHubSpotClientAsync } = await import('../src/api/hubspot-client.js');
    const call = async () => (await getHubSpotClientAsync()).listObjects('contacts');
    const rejected = expect(call()).rejects.toMatchObject({ statusCode: 401 });
    if (mode === 'overlap') {
      await apiStarted;
      // Use a near-expiry access token that is still current at the host.
      const { getAccountManager } = await import('../src/modules/accounts/manager.js');
      const manager = getAccountManager();
      const token = await manager.loadToken('jane@example.com');
      await manager.saveToken('jane@example.com', { ...token, expires_at: Date.now() + 1_000 });
      const admission = bridge.pauseNextAdmission();
      const waiting = expect(call()).resolves.toEqual({ results: [] });
      await admission.started;
      releaseApi();
      await rejected;
      admission.release();
      await waiting;
      await expect(call()).resolves.toEqual({ results: [] });
    } else {
      await rejected;
      await expect(Promise.all([call(), call()])).resolves.toEqual([{ results: [] }, { results: [] }]);
    }
    expect(spends).toBe(1);
    expect(bridge.calls.filter(call => call.op === 'beforeRefresh').map(call => call.rejectedAccessToken))
      .toEqual(mode === 'standalone' ? [] : mode === 'overlap' ? [undefined, 'old-access'] : ['old-access']);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.skipIf(process.platform === 'win32')('tightens the credential folder before a renewal that fails', async () => {
  const { expect, vi } = testing;
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-renewal-dir-'));
  try {
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    const fixture = await prepare(directory);
    const credentials = path.join(directory, 'credentials');
    const originalUmask = process.umask(0);
    try {
      fs.chmodSync(credentials, 0o755);
    } finally {
      process.umask(originalUmask);
    }
    vi.stubGlobal('fetch', async () => json({ error: 'invalid_grant' }, 400));
    await expect(fixture.refresh()).resolves.toMatchObject({ status: 'auth_required' });
    expect(fs.statSync(credentials).mode & 0o777).toBe(0o700);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.each(['permit', 'standalone'])('saves the rotated sign-in as expired when rejection arrives during save preparation (%s)', async mode => {
  testing.vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-save-rejection-'));
  try {
    const bridge = new FakeBridge(directory);
    bridge.strictRenewals = true;
    testing.vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode === 'permit' ? bridge.statePath : '');
    const fixture = await prepare(directory);
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const manager = getAccountManager();
    const readToken = manager.getToken.bind(manager);
    let rejected: string | undefined;
    let grants = 0;
    testing.vi.spyOn(manager, 'getToken').mockImplementation(async (...args) => {
      const current = await readToken(...args);
      if (grants === 1) rejected = 'rejected-access';
      return current;
    });
    const writes: { access: string; expiry?: number }[] = [];
    const persist = manager.saveToken.bind(manager);
    testing.vi.spyOn(manager, 'saveToken').mockImplementation(async (email, token, options) => {
      writes.push({ access: token.access_token, expiry: token.expires_at });
      await persist(email, token, options);
    });
    testing.vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      const expected = grants === 0 ? 'old-refresh' : 'first-rotation';
      if (fixture.requestRefreshToken(init) !== expected) return json({ error: 'invalid_grant' }, 400);
      grants++;
      return json({ access_token: grants === 1 ? 'rejected-access' : 'fresh-access',
        refresh_token: grants === 1 ? 'first-rotation' : 'second-rotation', expires_in: 3600, token_type: 'bearer' });
    });

    if (mode === 'permit') {
      await testing.expect(fixture.refresh(() => rejected)).resolves.toMatchObject({ status: 'ok' });
      testing.expect(bridge.calls.filter(call => call.op === 'publishRefresh').map(call => call.publication?.outcome.kind))
        .toEqual(['success', 'success']);
    } else {
      await testing.expect(fixture.refresh(() => rejected)).rejects.toMatchObject({ name: 'RefreshTransientError' });
      testing.expect(fixture.saved()).toEqual({ accessToken: 'rejected-access', refreshToken: 'first-rotation' });
      await testing.expect(fixture.refresh(() => rejected)).resolves.toMatchObject({ status: 'ok' });
    }
    testing.expect(writes.map(write => write.access)).toEqual(['rejected-access', 'fresh-access']);
    testing.expect(writes[0].expiry).toBeLessThan(Date.now());
    testing.expect(fixture.saved().accessToken).toBe('fresh-access');
  } finally {
    testing.vi.restoreAllMocks();
    testing.vi.unstubAllGlobals();
    testing.vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it('does not return a bearer rejected during the standalone write', async () => {
  const { expect, vi } = testing;
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-post-write-'));
  try {
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    const fixture = await prepare(directory);
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const manager = getAccountManager();
    const persist = manager.saveToken.bind(manager);
    let rejected: string | undefined;
    vi.spyOn(manager, 'saveToken').mockImplementationOnce(async (...args) => {
      await persist(...args);
      rejected = 'fresh-access';
    });
    vi.stubGlobal('fetch', async () => json({
      access_token: 'fresh-access', refresh_token: 'new-refresh', expires_in: 3600, token_type: 'bearer',
    }));
    await expect(fixture.refresh(() => rejected)).rejects.toMatchObject({ name: 'RefreshTransientError' });
    expect(fixture.saved().refreshToken).toBe('new-refresh');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

testing.it.each([false, true])('does not return a bearer refused during renewal (replacement client: %s)', async replaceClient => {
  const { expect, vi } = testing;
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hubspot-client-rejection-'));
  try {
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    const email = 'jane@example.com';
    vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', email);
    await prepare(directory, Date.now() + 3600000);
    const { getHubSpotClientAsync } = await import('../src/api/hubspot-client.js');
    const { getAccountManager } = await import('../src/modules/accounts/manager.js');
    const oauth = await import('../src/modules/accounts/oauth.js');
    const client = await getHubSpotClientAsync(email);
    const manager = getAccountManager();
    const token = await manager.loadToken(email);
    await manager.saveToken(email, { ...token, expires_at: 1 });
    vi.stubGlobal('fetch', async () => json({}, 401));
    vi.spyOn(oauth, 'refreshTokenForAccount').mockImplementationOnce(async () => {
      const renewed = replaceClient ? { ...token, access_token: 'replacement-access' } : token;
      if (replaceClient) await manager.saveToken(email, renewed);
      const liveClient = replaceClient ? await getHubSpotClientAsync(email) : client;
      await expect(liveClient.listObjects('contacts')).rejects.toMatchObject({ statusCode: 401 });
      return { status: 'ok', token: renewed };
    });
    await expect(getHubSpotClientAsync(email)).rejects.toMatchObject({ name: 'RefreshTransientError' });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
