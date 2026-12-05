import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeBridge, json } from '../../../packages/connector-renewal-client/test/fake-bridge.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(['current', 'needs_re_sign_in', 'wait'])('configure validates and saves the typed sign-in despite old grant %s', async admission => {
  vi.resetModules();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'configure-renewal-'));
  try {
    const bridge = new FakeBridge(directory);
    bridge.admission = admission;
    vi.stubEnv('REBEL_RENEWAL_COORDINATOR_STATE', bridge.statePath);
    vi.stubEnv('MCP_HOST_BRIDGE_STATE', bridge.statePath);
    const providerCalls: RequestInit[] = [];
    const configured: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://127.0.0.1:')) {
        if (url.endsWith('/configure')) configured.push(JSON.parse(String(init?.body)));
        return bridge.fetch(url, init);
      }
      if (url === 'https://wd5-services1.workday.com/ccx/oauth2/acme/token') {
        providerCalls.push(init!);
        expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('typed-refresh');
        expect(new Headers(init?.headers).get('authorization')).toBe('Basic ' + Buffer.from('typed-client:typed-secret').toString('base64'));
        return json({ access_token: 'typed-access', refresh_token: 'typed-rotated', expires_in: 3600, token_type: 'bearer' });
      }
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer typed-access');
      return json({ data: [] });
    });
    const auth = await import('../src/auth.js');
    auth.setDnsLookupForTesting(async () => [{ address: '93.184.216.34', family: 4 }]);
    const { registerConfigureTools } = await import('../src/tools/configure.js');
    let run: (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
    const server = { registerTool: (_name: string, _schema: unknown, handler: typeof run) => { run = handler; } };
    registerConfigureTools(server as unknown as McpServer);
    const response = await run!({ host: 'wd5-services1.workday.com', tenant: 'acme', client_id: 'typed-client', client_secret: 'typed-secret', refresh_token: 'typed-refresh' });
    const result = JSON.parse(response.content[0].text);
    expect(result.ok).toBe(true);
    expect(providerCalls).toHaveLength(1);
    expect(configured).toEqual([expect.objectContaining({ refreshToken: 'typed-rotated', clientId: 'typed-client', clientSecret: 'typed-secret' })]);
    expect(bridge.calls).toHaveLength(0);
    expect(bridge.saves).toEqual(['typed-rotated']);
    expect(await auth.getAccessToken()).toBe('typed-access');
    expect(providerCalls).toHaveLength(1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
