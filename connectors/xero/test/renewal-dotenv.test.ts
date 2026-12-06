import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('resolves coordination after dotenv loads and keeps that resolved mode', async () => {
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xero-dotenv-renewal-'));
  try {
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', undefined);
    vi.stubEnv('XERO_CLIENT_ID', 'client'); vi.stubEnv('XERO_CLIENT_SECRET', 'fixture');
    vi.stubEnv('XERO_REFRESH_TOKEN', 'old-refresh'); vi.stubEnv('XERO_CLIENT_BEARER_TOKEN', '');
    const envPath = path.join(directory, '.env');
    fs.writeFileSync(envPath, `MCP_RENEWAL_COORDINATOR_STATE=${path.join(directory, 'missing-coordinator.json')}\n`);
    const { default: dotenv } = await import('dotenv');
    const configure = dotenv.config.bind(dotenv);
    vi.spyOn(dotenv, 'config').mockImplementation(() => configure({ path: envPath }));
    // This dependency evaluates before its importer's dotenv.config().
    const grant = await import('../src/auth/token-grant.js');
    const provider = vi.fn(); vi.stubGlobal('fetch', provider);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { xeroClient } = await import('../src/clients/xero-client.js');
    await expect(xeroClient.authenticate()).rejects.toThrow('Xero sign-in renewal is temporarily unavailable. Please try again.');
    const coordinator = grant.getRenewalCoordinator();
    expect(coordinator).toBeDefined();
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
    expect(grant.getRenewalCoordinator()).toBe(coordinator);
    expect(provider).not.toHaveBeenCalled();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
