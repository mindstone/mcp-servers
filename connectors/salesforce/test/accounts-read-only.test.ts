import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadAccounts, saveAccounts } from '../src/auth.js';

const { chmod } = vi.hoisted(() => ({ chmod: vi.fn(() => {
  throw Object.assign(new Error('Read-only fixture'), { code: 'EROFS' });
}) }));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  chmodSync: chmod,
}));

it.skipIf(process.platform === 'win32')('loads a readable sign-in without chmod on a read-only mount', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-read-only-'));
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  const account = { id: 'fixture', username: 'sales@example.com', instanceUrl: 'https://example.com' };
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  try {
    expect(loadAccounts().accounts).toEqual([account]);
    expect(chmod).not.toHaveBeenCalled();
    expect(() => saveAccounts({ accounts: [] })).toThrow('Read-only fixture');
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
