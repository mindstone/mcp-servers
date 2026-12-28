import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { authenticate, execAgentBrowser as run } from '../src/browser-client.js';

it.skipIf(!process.env.RUN_BROWSER_WINDOW_TEST)('lists both tabs, protects a folded draft and saves sign-in on deliberate close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'window-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('AGENT_BROWSER_SOCKET_DIR', dir);
  vi.stubEnv('AGENT_BROWSER_NAMESPACE', '');
  vi.stubEnv('AGENT_BROWSER_SESSION', 'window-' + randomBytes(5).toString('hex'));
  vi.stubEnv('AGENT_BROWSER_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('AGENT_BROWSER_SESSION_NAME', 'window-test');
  vi.stubEnv('BROWSER_AUTOMATION_SHOW_WINDOW', 'false');
  const site = createServer((req, res) => {
    if (req.url === '/download') {
      res.setHeader('Content-Disposition', 'attachment; filename="example.txt"');
      res.end('example file');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(req.headers['user-agent'] + '<title>Fixture</title><details open><summary>Draft</summary><input id="draft"></details><a href="/download" download>Download</a>');
  });
  await new Promise<void>((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = site.address();
  if (!address || typeof address === 'string') throw new Error('Missing local server');
  const base = `http://127.0.0.1:${address.port}`;
  const tabs = async () => (await run(['tab', 'list'])).stdout;
  try {
    await authenticate(base + '/login');
    expect((await run(['get', 'text', 'body'])).stdout).not.toContain('HeadlessChrome');
    await run(['eval', 'document.cookie = "example=present; Path=/"']);
    await run(['close']);
    const saved = readdirSync(join(dir, '.agent-browser', 'sessions')).filter(name => /\.json(\.enc)?$/.test(name));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/\.json\.enc$/);

    await run(['open', base + '/draft']);
    expect((await run(['get', 'text', 'body'])).stdout).toContain('HeadlessChrome');
    expect((await run(['eval', 'document.cookie.includes("example=present")'])).stdout).toContain('true');
    await run(['download', 'a', join(dir, 'example.txt')]);
    expect(readFileSync(join(dir, 'example.txt'), 'utf8')).toBe('example file');
    await run(['fill', '#draft', 'example draft']);
    await run(['click', 'summary']);
    await run(['tab', 'new', base + '/two']);
    for (let i = 0; i < 2; i++) {
      await expect(authenticate(base + '/login')).rejects.toMatchObject({
        code: 'UNSENT_WORK',
        resolution: expect.stringMatching(/<untrusted-content[^]*\/draft[^]*\/two[^]*<\/untrusted-content>/),
      });
    }
    const stillOpen = await tabs();
    expect(stillOpen).toContain('/draft');
    expect(stillOpen).toContain('/two');
    await run(['tab', 't1']);
    expect((await run(['eval', 'document.querySelector("#draft").value'])).stdout).toContain('example draft');
    await run(['close']);
    await authenticate(base + '/login');
    expect((await run(['eval', 'document.cookie.includes("example=present")'])).stdout).toContain('true');
  } finally {
    site.close();
    await run(['close']);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it.skipIf(!process.env.RUN_BROWSER_WINDOW_TEST)('navigates hidden after Chrome closes outside the connector and the daemon survives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'window-'));
  const session = 'window-' + randomBytes(5).toString('hex');
  vi.stubEnv('HOME', dir);
  vi.stubEnv('AGENT_BROWSER_SOCKET_DIR', dir);
  vi.stubEnv('AGENT_BROWSER_SESSION', session);
  vi.stubEnv('AGENT_BROWSER_NAMESPACE', '');
  vi.stubEnv('AGENT_BROWSER_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('AGENT_BROWSER_SESSION_NAME', 'window-test');
  vi.stubEnv('BROWSER_AUTOMATION_SHOW_WINDOW', 'false');
  const cli = createRequire(import.meta.url).resolve('agent-browser/bin/agent-browser.js');
  const endpoint = () => {
    try {
      return JSON.parse(execFileSync(process.execPath, [cli, 'get', 'cdp-url', '--json'], { encoding: 'utf8' })).data.cdpUrl;
    } catch (error) {
      const stdout = (error as { stdout?: string }).stdout;
      if (stdout && JSON.parse(stdout).error === 'Browser not launched') return null;
      throw error;
    }
  };
  const pidFile = join(dir, session + '.pid');
  const requests = new Map<string, string>();
  const site = createServer((req, res) => {
    requests.set(req.url ?? '', req.headers['user-agent'] ?? '');
    res.end('Invented sign-in');
  });
  try {
    await new Promise<void>((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server');
    const base = 'http://127.0.0.1:' + address.port;
    await authenticate(base + '/login');
    expect(requests.get('/login')).toMatch(/ Chrome\//);
    const pid = readFileSync(pidFile, 'utf8');
    const socket = new WebSocket(endpoint());
    await new Promise<void>((resolve) => {
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      socket.onclose = () => resolve();
    });
    await expect.poll(endpoint, { timeout: 5000 }).toBeNull();
    expect(readFileSync(pidFile, 'utf8')).toBe(pid);
    process.kill(Number(pid), 0);
    await run(['open', base + '/next']);
    expect(requests.get('/next')).toContain('HeadlessChrome/');
    expect(readFileSync(pidFile, 'utf8')).toBe(pid);
  } finally {
    site.close();
    try {
      if (existsSync(pidFile)) await run(['close']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 60_000);
