import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConditionalBridge } from '../../../packages/connector-renewal-client/test/conditional-bridge.js';
import { json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

describe.each(['direct', 'permit', 'legacy'])('%s conditional saves', mode => {
  async function setup() {
    vi.resetModules();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conditional-renewal-'));
    const bridge = new ConditionalBridge(directory);
    bridge.admission = mode;
    vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode === 'direct' ? '' : bridge.statePath);
    vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
    vi.stubEnv('XERO_CLIENT_ID', 'fixture-client');
    vi.stubEnv('XERO_CLIENT_SECRET', 'fixture-secret');
    vi.stubEnv('XERO_REFRESH_TOKEN', 'initial-refresh');
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { RefreshTokenXeroClient } = await import('../src/clients/xero-client.js');
    const keys = { clientId: 'fixture-client', clientSecret: 'fixture-secret' };
    return { bridge, logs, RefreshTokenXeroClient, keys };
  }

  it('finishes an old refresh after a new browser sign-in without overwriting or retrying it', async () => {
    const { bridge, logs, RefreshTokenXeroClient, keys } = await setup();
    let release!: (response: Response) => void;
    let providerCalls = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (url.includes('/token')) {
        providerCalls++;
        const token = new URLSearchParams(String(init?.body)).get('refresh_token');
        if (token === 'initial-refresh') return new Promise<Response>(resolve => { release = resolve; });
        return json({ access_token: 'new-access', refresh_token: 'new-rotation', expires_in: 1800 });
      }
      return json([{ tenantId: 'fixture-tenant' }]);
    });
    const oldClient = new RefreshTokenXeroClient(keys, 'initial-refresh');
    const flight = oldClient.authenticate();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // Browser sign-in saves on the host; a newly spawned client starts with it.
    bridge.stored = 'new-sign-in';
    release(json({ access_token: 'old-access', refresh_token: 'old-rotation', expires_in: 1800 }));
    await flight;
    await oldClient.authenticate();
    expect(bridge.stored).toBe('new-sign-in');
    await new RefreshTokenXeroClient(keys, 'new-sign-in').authenticate();
    await vi.waitFor(() => expect(bridge.stored).toBe('new-rotation'));
    expect(bridge.attempts).toEqual([
      { refreshToken: 'old-rotation', replaces: ['initial-refresh'] },
      { refreshToken: 'new-rotation', replaces: ['new-sign-in'] },
    ]);
    expect(bridge.saves).toEqual(['new-rotation']);
    expect(providerCalls).toBe(2);
    await vi.waitFor(() => expect(JSON.stringify(logs.mock.calls)).toContain('newer sign-in'));
  });

  it('advances the predecessor only after an acknowledged save', async () => {
    const { bridge, RefreshTokenXeroClient, keys } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    let rotation = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (!url.includes('/token')) return json([{ tenantId: 'fixture-tenant' }]);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 1800 });
    });
    const client = new RefreshTokenXeroClient(keys, 'initial-refresh');
    await client.authenticate();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-1'));
    await new Promise<void>(resolve => setImmediate(resolve));
    vi.advanceTimersByTime(1800 * 1000);
    await client.authenticate();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-2'));
    expect(bridge.attempts).toEqual([
      { refreshToken: 'rotation-1', replaces: ['initial-refresh'] },
      { refreshToken: 'rotation-2', replaces: ['rotation-1'] },
    ]);
  });
  it('leaves the saved predecessor unchanged when a save fails', async () => {
    const { bridge, logs, RefreshTokenXeroClient, keys } = await setup();
    const client = new RefreshTokenXeroClient(keys, 'initial-refresh');
    vi.useFakeTimers({ toFake: ['Date'] });
    let rotation = 0;
    bridge.saveSucceeds = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (!url.includes('/token')) return json([{ tenantId: 'fixture-tenant' }]);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 1800 });
    });
    if (mode === 'direct') {
      await client.authenticate();
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
      vi.advanceTimersByTime(1800 * 1000);
    } else {
      await expect(client.authenticate()).rejects.toThrow('could not be saved');
    }
    expect(bridge.stored).toBe('initial-refresh');
    bridge.saveSucceeds = true;
    await client.authenticate();
    await vi.waitFor(() => expect(bridge.saves).toHaveLength(1));
    expect(bridge.attempts).toEqual([
      { refreshToken: 'rotation-1', replaces: ['initial-refresh'] },
      { refreshToken: mode === 'direct' ? 'rotation-2' : 'rotation-1', replaces: mode === 'direct' ? ['initial-refresh', 'rotation-1'] : ['initial-refresh'] },
    ]);
  });

  if (mode === 'permit') it('saves a rotation of a permit token newer than the local baseline', async () => {
    const { bridge, logs, RefreshTokenXeroClient, keys } = await setup();
    const client = new RefreshTokenXeroClient(keys, 'initial-refresh');
    vi.useFakeTimers({ toFake: ['Date'] });
    bridge.permitRefreshToken = 'mirror-refresh';
    bridge.stored = 'mirror-refresh';
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (!url.includes('/token')) return json([{ tenantId: 'fixture-tenant' }]);
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('mirror-refresh');
      return json({ access_token: 'fresh-access', refresh_token: 'rotation-1', expires_in: 3600, token_type: 'bearer' });
    });
    await client.authenticate();
    expect(bridge.stored).toBe('rotation-1');
    expect(bridge.attempts).toEqual([{ refreshToken: 'rotation-1', replaces: ['initial-refresh', 'mirror-refresh'] }]);
  });

  it('continues rotating after an applied save loses its acknowledgement', async () => {
    const { bridge, logs, RefreshTokenXeroClient, keys } = await setup();
    const client = new RefreshTokenXeroClient(keys, 'initial-refresh');
    vi.useFakeTimers({ toFake: ['Date'] });
    bridge.loseSaveAcknowledgement = true;
    let rotation = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (!url.includes('/token')) return json([{ tenantId: 'fixture-tenant' }]);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 1800 });
    });
    if (mode === 'direct') {
      await client.authenticate();
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
    } else {
      await expect(client.authenticate()).rejects.toThrow('could not be saved');
      await client.authenticate();
    }
    expect(bridge.stored).toBe('rotation-1');
    vi.advanceTimersByTime(1800 * 1000);
    await client.authenticate();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-2'));
    expect(bridge.attempts.at(-1)).toEqual({
      refreshToken: 'rotation-2',
      replaces: mode === 'direct' ? ['initial-refresh', 'rotation-1'] : ['rotation-1'],
    });
    expect(rotation).toBe(2);
  });

});
