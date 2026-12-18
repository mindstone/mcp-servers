/**
 * Sign-in mode, saved sign-in files and the account-list status fields:
 * - the mode is decided once at start-up, and a server without its OAuth client still starts;
 * - saved sign-ins carry a schemaVersion, older files load unchanged, newer ones are left alone;
 * - a missing, damaged or unreadable file each gets its own error and recovery text.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TOKEN_FILE_SCHEMA_VERSION,
  TokenFileError,
  decodeTokenFile,
  encodeTokenFile,
} from '../src/modules/accounts/tokenFile.js';
import { authModeBanner, resolveAuthMode } from '../src/modules/accounts/authMode.js';
// Imported at load so its interceptor is listening before any test runs.
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';

const EMAIL = 'user@example.com';
const TOKEN_FILE = 'user-example-com.token.json';
const TOKEN = {
  access_token: 'access-token',
  refresh_token: 'refresh-token',
  expiry_date: Date.now() + 3_600_000,
  scope: 'https://mail.google.com/',
};

let directory: string | undefined;

function makeDir(prefix: string): string {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  if (directory) {
    // Undo any unreadable file so the folder can be removed.
    for (const name of fs.readdirSync(directory, { recursive: true }) as string[]) {
      try { fs.chmodSync(path.join(directory, name), 0o700); } catch { /* already gone */ }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
  directory = undefined;
});

describe('auth mode', () => {
  it('is bridge only when both client values are set', () => {
    expect(resolveAuthMode({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' })).toBe('bridge');
    expect(resolveAuthMode({ GOOGLE_CLIENT_ID: 'id' })).toBe('unconfigured');
    expect(resolveAuthMode({ GOOGLE_CLIENT_SECRET: 'secret' })).toBe('unconfigured');
    expect(resolveAuthMode({})).toBe('unconfigured');
  });

  it('logs the start-up banner to stderr, never to the MCP protocol stream on stdout', async () => {
    vi.stubEnv('LOG_MODE', '');
    vi.stubEnv('GOOGLE_CLIENT_ID', '');
    vi.resetModules();
    const { GoogleOAuthClient } = await import('../src/modules/accounts/oauth.js');
    // In Node, console.info and console.log write to stdout; console.warn and console.error to stderr.
    const stdout = [vi.spyOn(console, 'info').mockImplementation(() => {}), vi.spyOn(console, 'log').mockImplementation(() => {})];
    const stderr = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})];
    new GoogleOAuthClient();
    for (const spy of stdout) expect(spy).not.toHaveBeenCalled();
    expect(stderr.flatMap(spy => spy.mock.calls.flat()).join(' ')).toContain('unconfigured');
  });

  it('the start-up banner names the mode and what is missing, never a value', () => {
    const env = { GOOGLE_CLIENT_ID: 'id-value-123', GOOGLE_CLIENT_SECRET: 'secret-value-456' };
    const bridge = authModeBanner('bridge', env);
    expect(bridge).toMatch(/^Auth mode: bridge/);
    expect(bridge).not.toContain('id-value-123');
    expect(bridge).not.toContain('secret-value-456');
    expect(authModeBanner('unconfigured', { GOOGLE_CLIENT_ID: 'id-value-123' }))
      .toBe('Auth mode: unconfigured (missing GOOGLE_CLIENT_SECRET); tools will return setup instructions');
  });
});

describe('token file schema', () => {
  it('writes the current schemaVersion and reads it back without the field', () => {
    const text = encodeTokenFile({ ...TOKEN, schemaVersion: 99 });
    expect(JSON.parse(text)).toEqual({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION, ...TOKEN });
    expect(decodeTokenFile(text)).toEqual({ token: TOKEN, fromVersion: TOKEN_FILE_SCHEMA_VERSION });
  });

  it('reads a file without schemaVersion as version 1', () => {
    expect(decodeTokenFile(JSON.stringify(TOKEN))).toEqual({ token: TOKEN, fromVersion: 1 });
  });

  it('refuses a newer version as unsupported and a malformed one as damaged', () => {
    const cases: Array<[unknown, string]> = [
      [TOKEN_FILE_SCHEMA_VERSION + 1, 'unsupported_version'],
      ...[0, -1, 1.5, '1', null].map((version): [unknown, string] => [version, 'corrupt']),
    ];
    for (const [schemaVersion, kind] of cases) {
      const error = (() => {
        try { decodeTokenFile(JSON.stringify({ ...TOKEN, schemaVersion })); } catch (e) { return e; }
        return undefined;
      })();
      expect(error, String(schemaVersion)).toBeInstanceOf(TokenFileError);
      expect((error as TokenFileError).kind, String(schemaVersion)).toBe(kind);
    }
  });

  it('calls bad JSON or a non-object damaged', () => {
    for (const text of ['{"access_token": "abc', '', 'null', '[]', '"text"']) {
      expect(() => decodeTokenFile(text), text).toThrow(expect.objectContaining({ kind: 'corrupt' }));
    }
  });

  it('runs migration steps in order up to the current version', () => {
    const migrations = {
      1: (token: Record<string, unknown>) => ({ ...token, step1: true }),
      2: (token: Record<string, unknown>) => ({ ...token, step2: true, schemaVersion: 'ignored' }),
    };
    expect(decodeTokenFile(JSON.stringify(TOKEN), migrations, 3))
      .toEqual({ token: { ...TOKEN, step1: true, step2: true }, fromVersion: 1 });
    expect(decodeTokenFile(JSON.stringify({ ...TOKEN, schemaVersion: 2 }), migrations, 3))
      .toEqual({ token: { ...TOKEN, step2: true }, fromVersion: 2 });
  });

  it('refuses a version with no migration step instead of guessing', () => {
    expect(() => decodeTokenFile(JSON.stringify(TOKEN), {}, 2))
      .toThrow(expect.objectContaining({ kind: 'unsupported_version' }));
  });
});

describe('TokenManager reads and writes versioned sign-ins', () => {
  async function tokenManager(setup: (credentialsPath: string) => void = () => {}) {
    const root = makeDir('gws-token-schema-');
    const credentialsPath = path.join(root, 'credentials');
    fs.mkdirSync(credentialsPath, { mode: 0o700 });
    setup(credentialsPath);
    vi.stubEnv('CREDENTIALS_PATH', credentialsPath);
    vi.resetModules();
    const { TokenManager } = await import('../src/modules/accounts/token.js');
    return { manager: new TokenManager(), file: path.join(credentialsPath, TOKEN_FILE), credentialsPath };
  }

  it('saveToken writes schemaVersion and loadToken returns the token without it', async () => {
    const { manager, file } = await tokenManager();
    await manager.saveToken(EMAIL, TOKEN);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 1, ...TOKEN });
    await expect(manager.loadToken(EMAIL)).resolves.toEqual(TOKEN);
  });

  it('loads a host-written file without schemaVersion and leaves it as it was', async () => {
    const original = JSON.stringify(TOKEN);
    const { manager, file, credentialsPath } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), original, { mode: 0o600 });
    });
    await expect(manager.loadToken(EMAIL)).resolves.toEqual(TOKEN);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readdirSync(credentialsPath)).toEqual([TOKEN_FILE]);
  });

  it('refuses a newer schema with TOKEN_SCHEMA_UNSUPPORTED and does not touch the file', async () => {
    const newer = JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN });
    const { manager, file } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), newer, { mode: 0o600 });
    });
    await expect(manager.loadToken(EMAIL)).rejects.toMatchObject({
      name: 'AccountError',
      code: 'TOKEN_SCHEMA_UNSUPPORTED',
      resolution: expect.stringContaining('left unchanged'),
    });
    // The renewal paths pass it on too, rather than turning it into a status or rewriting the file.
    await expect(manager.autoRenewToken(EMAIL)).rejects.toMatchObject({ code: 'TOKEN_SCHEMA_UNSUPPORTED' });
    await expect(manager.validateToken(EMAIL)).rejects.toMatchObject({ code: 'TOKEN_SCHEMA_UNSUPPORTED' });
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
  });

  const cannotRead = process.platform === 'win32' || process.getuid?.() === 0;
  const changedFiles = [
    { name: 'a newer file', code: 'TOKEN_SCHEMA_UNSUPPORTED', skip: false,
      change: (file: string) => fs.writeFileSync(file, JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN, hostField: 'kept' })) },
    { name: 'a damaged file', code: 'TOKEN_CORRUPT', skip: false,
      change: (file: string) => fs.writeFileSync(file, '{"access_token": "half-writ') },
    { name: 'an unreadable file', code: 'TOKEN_PERMISSION_DENIED', skip: cannotRead,
      change: (file: string) => fs.chmodSync(file, 0o000) },
  ];

  for (const { name, code, skip, change } of changedFiles) {
    it.skipIf(skip)(`a refresh that was running when ${name} appeared does not overwrite it, and reports it`, async () => {
      const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
      const { manager, file } = await tokenManager((dir) => {
        fs.writeFileSync(path.join(dir, TOKEN_FILE), expired, { mode: 0o600 });
      });
      let changed = '';
      manager.setOAuthClient({
        refreshToken: async () => {
          change(file); // the file changes while Google answers
          fs.chmodSync(file, 0o600);
          changed = fs.readFileSync(file, 'utf8');
          change(file);
          return { access_token: 'fresh-access', expiry_date: Date.now() + 3_600_000 };
        },
      } as never);
      await expect(manager.autoRenewToken(EMAIL)).rejects.toMatchObject({ code });
      await expect(manager.saveToken(EMAIL, TOKEN)).rejects.toMatchObject({ code });
      fs.chmodSync(file, 0o600);
      expect(fs.readFileSync(file, 'utf8')).toBe(changed);
    });
  }

  it('a refresh the coordinator stops because the file changed reports the file, not a retryable failure', async () => {
    const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
    const newer = JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN });
    const { manager, file } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), expired, { mode: 0o600 });
    });
    const { RenewalWaitError } = await import('../src/connectorRenewalClient.js');
    // What the coordinator throws when its callback's re-read is refused: the outcome is
    // published, then the caller is told to wait, on both attempts.
    const refreshToken = vi.fn(async () => {
      fs.writeFileSync(file, newer);
      throw new RenewalWaitError();
    });
    manager.setOAuthClient({ refreshToken } as never);
    await expect(manager.autoRenewToken(EMAIL)).rejects.toMatchObject({ code: 'TOKEN_SCHEMA_UNSUPPORTED' });
    expect(refreshToken).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
  });

  it('a refresh that fails twice for a temporary reason is still retryable when the file is fine', async () => {
    const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
    const { manager } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), expired, { mode: 0o600 });
    });
    const { RenewalWaitError } = await import('../src/connectorRenewalClient.js');
    manager.setOAuthClient({ refreshToken: vi.fn().mockRejectedValue(new RenewalWaitError()) } as never);
    await expect(manager.autoRenewToken(EMAIL)).resolves.toMatchObject({ success: false, canRetry: true });
  });

  it('keeps a saved-sign-in error that comes from the retry after a temporary refresh failure', async () => {
    const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
    const { manager } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), expired, { mode: 0o600 });
    });
    const { AccountError } = await import('../src/modules/accounts/types.js');
    const refreshToken = vi.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockRejectedValueOnce(new AccountError('Saved sign-in was written by a newer version', 'TOKEN_SCHEMA_UNSUPPORTED', 'Update this MCP server'));
    manager.setOAuthClient({ refreshToken } as never);
    await expect(manager.autoRenewToken(EMAIL)).rejects.toMatchObject({ code: 'TOKEN_SCHEMA_UNSUPPORTED' });
    expect(refreshToken).toHaveBeenCalledTimes(2);
  });

  it('the OAuth client passes a saved-sign-in error from inside a refresh through unchanged', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'client-secret');
    vi.resetModules();
    const { GoogleOAuthClient } = await import('../src/modules/accounts/oauth.js');
    const { AccountError } = await import('../src/modules/accounts/types.js');
    const client = new GoogleOAuthClient();
    const sdk = await client.getAuthClient();
    const refused = new AccountError('Saved sign-in is damaged', 'TOKEN_CORRUPT', 'Reconnect the Google account to replace it.');
    // A refresh runs on a client of its own, so the refresh is replaced on every client.
    vi.spyOn(Object.getPrototypeOf(sdk), 'refreshAccessToken').mockRejectedValue(refused as never);
    await expect(client.refreshToken('refresh-token')).rejects.toBe(refused);
  });

  it('calls a damaged file TOKEN_CORRUPT, with reconnect guidance and nothing from the file', async () => {
    const damaged = '{"access_token": "secret-fragment-abc", "refresh_tok';
    const { manager, file } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), damaged, { mode: 0o600 });
    });
    const error = await manager.loadToken(EMAIL).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TOKEN_CORRUPT', resolution: expect.stringMatching(/Reconnect/) });
    expect(`${String(error)} ${(error as { resolution: string }).resolution}`).not.toContain('secret-fragment-abc');
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('calls an unreadable file TOKEN_PERMISSION_DENIED and names the file, not the folder path', async () => {
    const { manager, credentialsPath } = await tokenManager((dir) => {
      fs.writeFileSync(path.join(dir, TOKEN_FILE), JSON.stringify(TOKEN), { mode: 0o000 });
    });
    const error = await manager.loadToken(EMAIL).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TOKEN_PERMISSION_DENIED' });
    const resolution = (error as { resolution: string }).resolution;
    expect(resolution).toContain(TOKEN_FILE);
    expect(resolution).toContain('CREDENTIALS_PATH');
    expect(resolution).not.toContain(credentialsPath);
  });

  it('a missing file is still the normal first-run state', async () => {
    const { manager } = await tokenManager();
    await expect(manager.loadToken(EMAIL)).resolves.toBeNull();
  });
});

describe('AccountManager and the account list', () => {
  async function setUp(options: { configured: boolean; tokens: Record<string, string> }) {
    const root = makeDir('gws-account-modes-');
    const credentialsPath = path.join(root, 'credentials');
    fs.mkdirSync(credentialsPath, { mode: 0o700 });
    const accountsPath = path.join(root, 'accounts.json');
    const emails = Object.keys(options.tokens);
    fs.writeFileSync(accountsPath, JSON.stringify({
      accounts: emails.map(email => ({ email, category: 'work', description: email })),
    }));
    for (const [email, contents] of Object.entries(options.tokens)) {
      fs.writeFileSync(path.join(credentialsPath, `${email.replace(/[^a-zA-Z0-9]/g, '-')}.token.json`), contents, { mode: 0o600 });
    }
    vi.stubEnv('CREDENTIALS_PATH', credentialsPath);
    vi.stubEnv('ACCOUNTS_PATH', accountsPath);
    vi.stubEnv('GOOGLE_CLIENT_ID', options.configured ? 'client-id' : '');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', options.configured ? 'client-secret' : '');
    vi.resetModules();
    const accounts = await import('../src/modules/accounts/index.js');
    await accounts.initializeAccountModule();
    const { handleListWorkspaceAccounts } = await import('../src/tools/account-handlers.js');
    const list = async () => JSON.parse((await handleListWorkspaceAccounts()).content[0].text as string);
    return { manager: accounts.getAccountManager(), list, credentialsPath };
  }

  it('lists an account whose file changed during a stopped refresh as that error, not as signed in', async () => {
    const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
    const { manager, list, credentialsPath } = await setUp({ configured: true, tokens: { [EMAIL]: expired } });
    const { RenewalWaitError } = await import('../src/connectorRenewalClient.js');
    const file = path.join(credentialsPath, TOKEN_FILE);
    const tokens = (manager as unknown as { tokenManager: { setOAuthClient(client: unknown): void } }).tokenManager;
    tokens.setOAuthClient({
      refreshToken: async () => {
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN }));
        throw new RenewalWaitError();
      },
    });
    const result = await list();
    expect(result).toMatchObject({ connected: false, next_step: expect.stringContaining('auth_status.reason') });
    expect(result.accounts[0].auth_status).toMatchObject({ valid: false, status: 'ERROR' });
  });

  it('starts unconfigured without the client, refuses Google calls with setup steps, and reports it', async () => {
    const { manager, list } = await setUp({ configured: false, tokens: {} });
    expect(manager.authMode).toBe('unconfigured');
    await expect(manager.getAuthClient()).rejects.toMatchObject({
      code: 'AUTH_NOT_CONFIGURED',
      resolution: expect.stringContaining('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET'),
    });
    expect(await list()).toMatchObject({
      authMode: 'unconfigured',
      connected: false,
      capabilities: [],
      tokenSource: 'none',
      action_required: 'configure',
      next_step: expect.stringContaining('GOOGLE_CLIENT_ID'),
      accounts: [],
    });
  });

  it('does not count a saved sign-in as connected while unconfigured, and does not try to refresh it', async () => {
    const expired = JSON.stringify({ ...TOKEN, expiry_date: Date.now() - 1000 });
    const { list } = await setUp({ configured: false, tokens: { [EMAIL]: expired } });
    const result = await list();
    expect(result).toMatchObject({ authMode: 'unconfigured', connected: false, tokenSource: 'disk' });
    expect(result.accounts[0].auth_status).toMatchObject({
      valid: false,
      status: 'ERROR',
      reason: expect.stringContaining('GOOGLE_CLIENT_ID'),
    });
  });

  it('reports bridge mode, connected and disk when an account is signed in', async () => {
    const { manager, list } = await setUp({ configured: true, tokens: { [EMAIL]: JSON.stringify(TOKEN) } });
    expect(manager.authMode).toBe('bridge');
    const result = await list();
    expect(result).toMatchObject({
      authMode: 'bridge',
      connected: true,
      capabilities: ['read', 'write'],
      tokenSource: 'disk',
      default_package_id: 'GoogleWorkspace-user-example-com',
    });
    expect(result).not.toHaveProperty('action_required');
  });

  it('asks to authenticate when configured with no signed-in account', async () => {
    const { list } = await setUp({ configured: true, tokens: {} });
    expect(await list()).toMatchObject({ authMode: 'bridge', connected: false, tokenSource: 'none', action_required: 'authenticate' });
  });

  it('marks only the damaged or newer sign-in, with its own reason, and still lists the rest', async () => {
    const { list } = await setUp({
      configured: true,
      tokens: {
        [EMAIL]: JSON.stringify(TOKEN),
        'damaged@example.com': '{not json',
        'newer@example.com': JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN }),
      },
    });
    const result = await list();
    const byEmail = Object.fromEntries(result.accounts.map((a: { email: string }) => [a.email, a]));
    expect(byEmail['damaged@example.com'].auth_status).toMatchObject({ valid: false, status: 'ERROR', reason: expect.stringMatching(/Reconnect/) });
    expect(byEmail['newer@example.com'].auth_status).toMatchObject({ valid: false, status: 'ERROR', reason: expect.stringMatching(/Update this MCP server/) });
    expect(byEmail[EMAIL].auth_status).toMatchObject({ valid: true, status: 'VALID' });
    expect(result.connected).toBe(true);
  });

  it('does not tell the caller to reconnect when the only account needs a different fix', async () => {
    const { list } = await setUp({
      configured: true,
      tokens: { [EMAIL]: JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN }) },
    });
    const result = await list();
    expect(result).toMatchObject({ connected: false, next_step: expect.stringContaining('auth_status.reason') });
    expect(result).not.toHaveProperty('action_required');
    expect(result.accounts[0].auth_status.reason).toMatch(/Update this MCP server/);
  });

  it('describes the account this server serves (the first listed), in either order', async () => {
    const damaged = 'damaged@example.com';

    let { list } = await setUp({ configured: true, tokens: { [damaged]: '{not json', [EMAIL]: JSON.stringify(TOKEN) } });
    let result = await list();
    expect(result).toMatchObject({ connected: false, next_step: expect.stringContaining('auth_status.reason') });
    expect(result).not.toHaveProperty('action_required');
    const served = await import('../src/modules/accounts/index.js');
    await expect(served.resolveEmail({})).resolves.toBe(damaged);
    await expect(served.resolveEmail({ email: EMAIL })).rejects.toThrow(/configured for damaged@example.com/);

    ({ list } = await setUp({ configured: true, tokens: { [EMAIL]: JSON.stringify(TOKEN), [damaged]: '{not json' } }));
    result = await list();
    expect(result).toMatchObject({ connected: true });
    expect(result).not.toHaveProperty('action_required');
    expect(result).not.toHaveProperty('next_step');

    const { list: listNew, credentialsPath } = await setUp({
      configured: true,
      tokens: { 'new@example.com': '{}', [damaged]: '{not json' },
    });
    fs.unlinkSync(path.join(credentialsPath, 'new-example-com.token.json'));
    result = await listNew();
    expect(result).toMatchObject({ connected: false, action_required: 'authenticate' });
    expect(result).not.toHaveProperty('next_step');
  });

  it('the current-time tool reports a saved-sign-in problem found by its time zone lookup instead of answering in UTC', async () => {
    const { manager, credentialsPath } = await setUp({ configured: true, tokens: { [EMAIL]: JSON.stringify(TOKEN) } });
    const file = path.join(credentialsPath, TOKEN_FILE);
    const newer = JSON.stringify({ schemaVersion: TOKEN_FILE_SCHEMA_VERSION + 1, ...TOKEN });
    const validate = manager.validateToken.bind(manager);
    let calls = 0;
    vi.spyOn(manager, 'validateToken').mockImplementation(async (...args) => {
      // The first check passes; the file changes before the time zone lookup reads it again.
      if (++calls === 2) fs.writeFileSync(file, newer);
      return validate(...args);
    });
    const { handleGetCurrentTime } = await import('../src/tools/calendar-handlers.js');
    await expect(handleGetCurrentTime({ email: EMAIL })).rejects.toMatchObject({ code: 'TOKEN_SCHEMA_UNSUPPORTED' });
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe('a server started without the OAuth client', () => {
  it('starts, lists every tool, reports the mode, and answers other tools with setup steps without calling Google', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

    const root = makeDir('gws-unconfigured-server-');
    fs.mkdirSync(path.join(root, 'credentials'), { mode: 0o700 });
    fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify({ accounts: [] }));
    vi.stubEnv('ACCOUNTS_PATH', path.join(root, 'accounts.json'));
    vi.stubEnv('CREDENTIALS_PATH', path.join(root, 'credentials'));
    vi.stubEnv('GOOGLE_CLIENT_ID', '');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
    const googleRequests: string[] = [];
    mswServer.use(http.all('*', ({ request }) => {
      googleRequests.push(`${request.method} ${request.url}`);
      return HttpResponse.json({}, { status: 400 });
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const connect = Server.prototype.connect;
    let sdkServer: InstanceType<typeof Server> | undefined;
    vi.spyOn(Server.prototype, 'connect').mockImplementation(function (this: InstanceType<typeof Server>) {
      sdkServer = this;
      return connect.call(this, serverTransport);
    });
    vi.resetModules();
    const { GSuiteServer } = await import('../src/tools/server.js');
    await new GSuiteServer().run();
    const client = new Client({ name: 'synthetic-test-client', version: '1.0.0' });
    try {
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const { allTools } = await import('../src/tools/definitions/index.js');
      expect(tools.map(tool => tool.name).sort()).toEqual(allTools.map(tool => tool.name).sort());

      const text = (result: Awaited<ReturnType<typeof client.callTool>>) =>
        JSON.parse((result.content as Array<{ text: string }>)[0].text);

      const listed = await client.callTool({ name: 'list_workspace_accounts', arguments: {} });
      expect(listed.isError).not.toBe(true);
      expect(text(listed)).toMatchObject({ authMode: 'unconfigured', connected: false, action_required: 'configure' });

      const others = tools.map(tool => tool.name).filter(name => name !== 'list_workspace_accounts');
      expect(others).toHaveLength(allTools.length - 1);
      for (const name of others) {
        const result = await client.callTool({ name, arguments: { email: EMAIL } });
        expect(result.isError, name).toBe(true);
        expect(text(result), name).toMatchObject({
          ok: false,
          next_step: expect.stringContaining('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET'),
        });
      }
      expect(googleRequests).toEqual([]);
    } finally {
      await client.close();
      await sdkServer?.close();
    }
  });
});
