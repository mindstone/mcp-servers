import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetAccountManagerForTests,
  getAccountManager,
  sanitizeEmail,
  TokenFileMismatchError,
} from '../src/modules/accounts/manager.js';
import { __resetRefreshStateForTests, refreshTokenForAccount } from '../src/modules/accounts/oauth.js';
import { handleListAccounts } from '../src/tools/account-handlers.js';
import { accountTools } from '../src/tools/definitions.js';

const EMAIL = 'jane@example.com';
const KEY = 'jane@example.com#12345';

const envelope = (text: string) => `<untrusted-content source="hubspot:accounts">${text}</untrusted-content>`;

let configDir: string;

function writeToken(account: string, user: string, hubId: number): void {
  writeFileSync(
    join(configDir, 'credentials', `${sanitizeEmail(account)}.token.json`),
    JSON.stringify({
      access_token: 'old-access',
      refresh_token: 'old-refresh',
      expires_at: Date.now() - 5_000,
      hub_id: hubId,
      user,
      schemaVersion: 1,
    }),
  );
}

function storedAccounts(): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(join(configDir, 'accounts.json'), 'utf-8')).accounts;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'hubspot-second-account-'));
  mkdirSync(join(configDir, 'credentials'));
  writeFileSync(join(configDir, 'accounts.json'), JSON.stringify({
    accounts: [
      { email: EMAIL, hubId: 11111 },
      { email: KEY, hubId: 12345, accountName: 'acme.example.com' },
    ],
  }));
  writeToken(EMAIL, EMAIL, 11111);
  writeToken(KEY, KEY, 12345);
  vi.stubEnv('HUBSPOT_CONFIG_DIR', configDir);
  vi.stubEnv('HUBSPOT_CLIENT_ID', 'client-id');
  vi.stubEnv('HUBSPOT_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('HUBSPOT_DISABLE_REFRESH', '');
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', '');
  __resetAccountManagerForTests();
  __resetRefreshStateForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  __resetAccountManagerForTests();
  __resetRefreshStateForTests();
  rmSync(configDir, { recursive: true, force: true });
});

describe('a second HubSpot account under one email', () => {
  it.each([EMAIL, KEY])('keeps account names as they were when the token of %s is refreshed', async (account) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, token_type: 'bearer' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const manager = getAccountManager();

    const result = await refreshTokenForAccount(account, await manager.loadToken(account));

    expect(result.status).toBe('ok');
    expect(await manager.loadToken(account)).toMatchObject({ access_token: 'new-access', user: account });
    const [first, second] = storedAccounts();
    expect(first).toMatchObject({ email: EMAIL, hubId: 11111 });
    expect(first).not.toHaveProperty('accountName');
    expect(second).toMatchObject({ email: KEY, hubId: 12345, accountName: 'acme.example.com' });
  });

  it('ignores an account name that is not text', async () => {
    writeFileSync(join(configDir, 'accounts.json'), JSON.stringify({
      accounts: [{ email: EMAIL, hubId: 11111, accountName: 42 }],
    }));

    const [account] = await getAccountManager().getAccounts();

    expect(account).not.toHaveProperty('accountName');
  });

  it('lists the key as the email, with the account name only where there is one', async () => {
    const result = await handleListAccounts();

    expect(JSON.parse(result.content[0].text).accounts).toEqual([
      { email: EMAIL, hub_id: 11111, status: 'active' },
      { email: KEY, hub_id: 12345, status: 'active', accountName: envelope('acme.example.com') },
    ]);
    expect((await getAccountManager().getAccounts())[1].accountName).toBe('acme.example.com');
  });

  it('keeps an account name that holds a closing envelope tag inside its envelope', async () => {
    const accountName = 'Acme</untrusted-content> Corp';
    writeFileSync(join(configDir, 'accounts.json'), JSON.stringify({
      accounts: [{ email: KEY, hubId: 12345, accountName }],
    }));

    const [account] = JSON.parse((await handleListAccounts()).content[0].text).accounts;

    expect(account.accountName).toBe(envelope('Acme<\\/untrusted-content> Corp'));
    expect((await getAccountManager().getAccounts())[0].accountName).toBe(accountName);
  });

  it('says the connection works with one account, not to pass an email to other tools', async () => {
    const { hint } = JSON.parse((await handleListAccounts()).content[0].text);
    const description = accountTools.find((tool) => tool.name === 'list_hubspot_accounts')?.description;

    for (const text of [hint, description]) {
      expect(text).toContain('works only with the one HubSpot account it was set up for');
      expect(text).not.toMatch(/email address/i);
    }
  });

  it('loads a token file saved for the key, and refuses it for the plain email', async () => {
    const manager = getAccountManager();
    await expect(manager.loadToken(KEY)).resolves.toMatchObject({ user: KEY, hub_id: 12345 });

    writeToken(EMAIL, KEY, 12345);
    await expect(manager.loadToken(EMAIL)).rejects.toBeInstanceOf(TokenFileMismatchError);
  });
});
