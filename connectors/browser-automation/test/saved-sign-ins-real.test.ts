import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

// Plan item 2.5: the pinned tool restores the connector's encrypted cookie.
it.skipIf(!process.env.RUN_BROWSER_WINDOW_TEST)('opens a local page signed in from the migrated file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sign-ins-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('AGENT_BROWSER_SOCKET_DIR', home);
  vi.stubEnv('BROWSER_AUTOMATION_SIGN_IN_KEY', '12'.repeat(32));
  for (const name of ['SESSION', 'SESSION_NAME', 'NAMESPACE', 'ENCRYPTION_KEY']) {
    vi.stubEnv('AGENT_BROWSER_' + name, undefined);
  }
  const server = createServer((req, res) => res.end(req.headers.cookie || 'missing'));
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server');
    const folder = join(home, '.agent-browser', 'sessions');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'mcp-default.json'), JSON.stringify({
      cookies: [{ name: 'login', value: 'invented', domain: '127.0.0.1', path: '/', expires: Date.now() / 1000 + 3600,
        httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [],
    }));
    const { execAgentBrowser } = await import('../src/browser-client.js');
    try {
      await execAgentBrowser(['open', 'http://127.0.0.1:' + address.port]);
      expect((await execAgentBrowser(['get', 'text', 'body'])).stdout).toContain('login=invented');
    } finally {
      await execAgentBrowser(['close']);
    }
  } finally {
    server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
