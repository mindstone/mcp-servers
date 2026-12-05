import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeBridge } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it.each([undefined, 7200])('current with null expiresAt uses token lifetime %s or the provider default', async lifetime => {
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-expiry-'));
  try {
    const bridge = new FakeBridge(directory);
    bridge.admission = 'current'; bridge.current.expiresAt = null;
    bridge.current.expires_in = lifetime;
    vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', bridge.statePath);
    vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      expect(url.startsWith('http://127.0.0.1:')).toBe(true);
      return bridge.fetch(url, init);
    });
    const auth = await import('../src/auth/token-grant.js');

    const result = await auth.requestRefreshGrant({ clientId: 'client', clientSecret: 'fixture' }, 'old-refresh');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected current token');
    expect(result.token.expires_in).toBe(lifetime ?? 1800);

  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
