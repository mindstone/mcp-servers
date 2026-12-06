import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConditionalBridge } from '../../../packages/connector-renewal-client/test/conditional-bridge.js';
import { json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

let directory: string;
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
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
    vi.stubEnv('WORKDAY_REFRESH_TOKEN', 'initial-refresh');
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const auth = await import('../src/auth.js');
    auth.setClientId('initial-client'); auth.setClientSecret('fixture');
    auth.setHost('wd5-services1.workday.com'); auth.setTenant('acme');
    auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
    return { auth, bridge, logs };
  }

  it('finishes an old refresh after configure without overwriting or retrying its rotation', async () => {
    const { auth, bridge, logs } = await setup();
    let release!: (response: Response) => void;
    let providerCalls = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      if (url.includes('/token')) {
        providerCalls++;
        const token = new URLSearchParams(String(init?.body)).get('refresh_token');
        if (token === 'initial-refresh') return new Promise<Response>(resolve => { release = resolve; });
        return json({ access_token: token === 'typed-refresh' ? 'typed-access' : 'next-access', refresh_token: token === 'typed-refresh' ? 'typed-rotated' : 'next-rotation', expires_in: 3600, token_type: 'bearer' });
      }
      return json({ data: [] });
    });
    const flight = auth.getAccessToken();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));

    const { registerConfigureTools } = await import('../src/tools/configure.js');
    let configure!: (args: unknown) => Promise<{ content: Array<{ text: string }> }>;
    registerConfigureTools({ registerTool: (_name: string, _schema: unknown, handler: typeof configure) => { configure = handler; } } as unknown as McpServer);
    expect(JSON.parse((await configure({ host: 'wd5-services1.workday.com', tenant: 'acme', client_id: 'typed-client', client_secret: 'typed-secret', refresh_token: 'typed-refresh' })).content[0].text).ok).toBe(true);
    expect(bridge.stored).toBe('typed-rotated');

    release(json({ access_token: 'old-access', refresh_token: 'old-rotation', expires_in: 3600, token_type: 'bearer' }));
    expect(await flight).toBe('typed-access');
    expect(await auth.getAccessToken()).toBe('typed-access');
    expect(auth.getRefreshToken()).toBe('typed-rotated');
    expect(bridge.stored).toBe('typed-rotated');
    // Coordinated grants reach the host before adoption; direct grants can discard
    // their result once configure has installed a newer in-memory sign-in.
    if (mode !== 'direct') {
      expect(bridge.attempts).toEqual([{ refreshToken: 'old-rotation', replaces: ['initial-refresh'] }]);
      await vi.waitFor(() => expect(JSON.stringify(logs.mock.calls)).toContain('newer sign-in'));
    }
    expect(providerCalls).toBe(2);
    expect(bridge.saves).not.toContain('old-rotation');
    auth.clearTokenCache();
    expect(await auth.getAccessToken()).toBe('next-access');
    await vi.waitFor(() => expect(bridge.stored).toBe('next-rotation'));
    expect(bridge.attempts.at(-1)).toEqual({ refreshToken: 'next-rotation', replaces: ['typed-rotated'] });
    expect(bridge.attempts.filter(attempt => attempt.refreshToken === 'old-rotation')).toHaveLength(mode === 'direct' ? 0 : 1);
  });

  it('refuses the old rotation after a sign-in outside this process, without retrying it', async () => {
    const { auth, bridge, logs } = await setup();
    let release!: (response: Response) => void;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      return new Promise<Response>(resolve => { release = resolve; });
    });
    const flight = auth.getAccessToken();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    bridge.stored = 'new-sign-in';
    release(json({ access_token: 'old-access', refresh_token: 'old-rotation', expires_in: 3600, token_type: 'bearer' }));
    expect(await flight).toBe('old-access');
    await vi.waitFor(() => expect(bridge.attempts).toHaveLength(1));
    expect(await auth.getAccessToken()).toBe('old-access');
    expect(bridge.stored).toBe('new-sign-in');
    expect(bridge.attempts).toEqual([{ refreshToken: 'old-rotation', replaces: ['initial-refresh'] }]);
    await vi.waitFor(() => expect(JSON.stringify(logs.mock.calls)).toContain('newer sign-in'));
    expect(bridge.saves).toEqual([]);
  });

  it('advances the predecessor only after an acknowledged save', async () => {
    const { auth, bridge } = await setup();
    let rotation = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 3600, token_type: 'bearer' });
    });
    await auth.getAccessToken();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-1'));
    await new Promise<void>(resolve => setImmediate(resolve));
    auth.clearTokenCache();
    await auth.getAccessToken();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-2'));
    expect(bridge.attempts).toEqual([
      { refreshToken: 'rotation-1', replaces: ['initial-refresh'] },
      { refreshToken: 'rotation-2', replaces: ['rotation-1'] },
    ]);
  });

  if (mode === 'legacy') it('renews from the in-memory rotation after a superseded legacy save', async () => {
    const { auth, bridge } = await setup();
    const spent: Array<string | null> = [];
    bridge.stored = 'new-sign-in';
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      const token = new URLSearchParams(String(init?.body)).get('refresh_token');
      spent.push(token);
      if (token === 'initial-refresh' && spent.length === 1) {
        return json({ access_token: 'first-access', refresh_token: 'first-rotation', expires_in: 3600, token_type: 'bearer' });
      }
      if (token === 'first-rotation') {
        return json({ access_token: 'second-access', refresh_token: 'second-rotation', expires_in: 3600, token_type: 'bearer' });
      }
      return json({ error: 'invalid_grant' }, 400);
    });
    expect(await auth.getAccessToken()).toBe('first-access');
    auth.clearTokenCache();
    await expect(auth.getAccessToken()).resolves.toBe('second-access');
    expect(spent).toEqual(['initial-refresh', 'first-rotation']);
    expect(bridge.stored).toBe('new-sign-in');
  });
  it('leaves the saved predecessor unchanged when a save fails', async () => {
    const { auth, bridge, logs } = await setup();
    let rotation = 0;
    bridge.saveSucceeds = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 3600, token_type: 'bearer' });
    });
    if (mode === 'direct') {
      await auth.getAccessToken();
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
      auth.clearTokenCache();
    } else {
      await expect(auth.getAccessToken()).rejects.toThrow('could not be saved');
    }
    expect(bridge.stored).toBe('initial-refresh');
    bridge.saveSucceeds = true;
    await auth.getAccessToken();
    await vi.waitFor(() => expect(bridge.saves).toHaveLength(1));
    expect(bridge.attempts).toEqual([
      { refreshToken: 'rotation-1', replaces: ['initial-refresh'] },
      { refreshToken: mode === 'direct' ? 'rotation-2' : 'rotation-1', replaces: mode === 'direct' ? ['initial-refresh', 'rotation-1'] : ['initial-refresh'] },
    ]);
  });

  if (mode === 'permit') it('saves a rotation of a permit token newer than the local baseline', async () => {
    const { auth, bridge, logs } = await setup();
    bridge.permitRefreshToken = 'mirror-refresh';
    bridge.stored = 'mirror-refresh';
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('mirror-refresh');
      return json({ access_token: 'fresh-access', refresh_token: 'rotation-1', expires_in: 3600, token_type: 'bearer' });
    });
    await auth.getAccessToken();
    expect(bridge.stored).toBe('rotation-1');
    expect(bridge.attempts).toEqual([{ refreshToken: 'rotation-1', replaces: ['initial-refresh', 'mirror-refresh'] }]);
  });

  it('continues rotating after an applied save loses its acknowledgement', async () => {
    const { auth, bridge, logs } = await setup();
    bridge.loseSaveAcknowledgement = true;
    let rotation = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) return bridge.fetch(url, init);
      rotation++;
      return json({ access_token: `access-${rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 3600, token_type: 'bearer' });
    });
    if (mode === 'direct') {
      await auth.getAccessToken();
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
    } else {
      await expect(auth.getAccessToken()).rejects.toThrow('could not be saved');
      await auth.getAccessToken();
    }
    expect(bridge.stored).toBe('rotation-1');
    auth.clearTokenCache();
    await auth.getAccessToken();
    await vi.waitFor(() => expect(bridge.stored).toBe('rotation-2'));
    expect(bridge.attempts.at(-1)).toEqual({
      refreshToken: 'rotation-2',
      replaces: mode === 'direct' ? ['initial-refresh', 'rotation-1'] : ['rotation-1'],
    });
    expect(rotation).toBe(2);
  });

});
