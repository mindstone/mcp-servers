import { execFile, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { browserNotLaunched, viaStdin } from './helpers/cli-input.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }));

const secret = 'ab'.repeat(32);
const input = 'BROWSER_AUTOMATION_SIGN_IN_KEY';
const key = 'AGENT_BROWSER_ENCRYPTION_KEY';
const namespace = 'AGENT_BROWSER_NAMESPACE';
const cookie = { name: 'login', value: 'invented', domain: 'a.test', path: '/' };
const site = { origin: 'https://a.test', localStorage: [{ name: 'account', value: 'a' }] };
const state = { cookies: [cookie], origins: [site] };
let home: string, plain: string, encrypted: string, pid: string;
let calls: NodeJS.ProcessEnv[];

beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), 'sign-ins-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('AGENT_BROWSER_SOCKET_DIR', home);
  vi.stubEnv('BROWSER_AUTOMATION_SHOW_WINDOW', undefined);
  vi.stubEnv('DISPLAY', ':1');
  for (const name of [namespace, key, 'AGENT_BROWSER_SESSION', 'AGENT_BROWSER_SESSION_NAME', 'AGENT_BROWSER_RESTORE_SAVE']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv(input, secret);
  const base = join(home, '.agent-browser');
  fs.mkdirSync(join(base, 'sessions'), { recursive: true });
  plain = join(base, 'sessions', 'mcp-default.json');
  encrypted = join(base, 'namespaces', 'mcp', 'state', 'sessions', 'mcp-default.json.enc');
  pid = join(home, 'default.pid');
  calls = [];
  vi.mocked(execFile).mockImplementation(viaStdin((_file, args, options, done) => {
    calls.push(options.env);
    if (args[1] === 'cdp-url') return done(browserNotLaunched());
    done(null, '', '');
  }, false));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function start(value: string | undefined = secret) {
  vi.resetModules();
  vi.stubEnv(input, value);
  vi.stubEnv(namespace, undefined);
  vi.stubEnv(key, undefined);
  return (await import('../src/saved-sign-ins.js')).useEncryptedSignIns();
}

function saved() {
  const b = fs.readFileSync(encrypted);
  const cipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), b.subarray(0, 12));
  cipher.setAuthTag(b.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]).toString());
}

function write(value: unknown = state) {
  fs.writeFileSync(plain, JSON.stringify(value));
}

// Plan item 2.4: the server connects even if the previous browser is still saving.
it('starts on stdio and finishes migration without a tool call', async () => {
  vi.resetModules();
  const connect = vi.fn();
  vi.doMock('../src/server.js', () => ({ createServer: () => ({ connect }) }));
  vi.doMock('../src/stop.js', () => ({ closeBrowserWhenHostStops: vi.fn() }));
  vi.doMock('../src/installGracefulFs.js', () => ({}));
  fs.writeFileSync(pid, String(process.pid));
  try {
    await import('../src/index.js');
    expect(connect).toHaveBeenCalledOnce();
    write();
    fs.unlinkSync(pid);
    await vi.waitFor(() => expect(fs.existsSync(plain)).toBe(false));
    expect(saved()).toEqual(state);
    expect(execFile).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../src/server.js');
    vi.doUnmock('../src/stop.js');
    vi.doUnmock('../src/installGracefulFs.js');
  }
});

// Plan item 2.4: startup alone moves sign-ins, once, even without a tool call.
it('moves at startup and remembers the promise', async () => {
  write();
  vi.resetModules();
  const { useEncryptedSignIns } = await import('../src/saved-sign-ins.js');
  const first = useEncryptedSignIns();
  expect(useEncryptedSignIns()).toBe(first);
  await first;
  expect(saved()).toEqual(state);
  expect(fs.existsSync(plain)).toBe(false);
  expect(process.env[input]).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
});

// Plan item 2.2: even the first window probe waits for the late save.
it.each(['ordinary', 'batch', 'authenticate', 'close'])('waits for the old browser before %s', async route => {
  vi.resetModules();
  const client = await import('../src/browser-client.js');
  vi.useFakeTimers();
  fs.writeFileSync(pid, String(process.pid));
  const command = route === 'authenticate' ? client.authenticate('https://a.test')
    : route === 'batch' ? client.execAgentBrowserBatch([['tab', 'list'], ['get', 'url']])
    : client.execAgentBrowser(route === 'close' ? ['close'] : ['get', 'url']);
  await vi.advanceTimersByTimeAsync(2000);
  expect(execFile).not.toHaveBeenCalled();
  write();
  fs.unlinkSync(pid);
  await vi.advanceTimersByTimeAsync(500);
  await command;
  expect(saved()).toEqual(state);
  expect(calls.length).toBeGreaterThan(0);
  for (const env of calls) expect(env).toMatchObject({ [key]: secret, [namespace]: 'mcp' });
});

// Plan item 2.2: a stuck browser keeps its address and file.
it('stays readable after twelve seconds', async () => {
  fs.writeFileSync(pid, String(process.pid));
  write();
  vi.resetModules();
  const mod = await import('../src/saved-sign-ins.js');
  vi.useFakeTimers();
  const waiting = mod.useEncryptedSignIns();
  await vi.advanceTimersByTimeAsync(12000);
  await waiting;
  expect(process.env[key]).toBeUndefined();
  expect(fs.existsSync(plain)).toBe(true);
  expect(execFile).not.toHaveBeenCalled();
});

// Plan item 2.2: stopping while waiting owns no browser.
it('stops without closing the old browser and retries on restart', async () => {
  vi.resetModules();
  fs.writeFileSync(pid, String(process.pid));
  const client = await import('../src/browser-client.js');
  const command = client.execAgentBrowser(['get', 'url']).catch(e => e);
  await client.closeBrowserOnStop();
  expect(await command).toBeInstanceOf(Error);
  expect(spawn).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  fs.unlinkSync(pid);
  write();
  await start();
  expect(saved()).toEqual(state);
});

// Plan item 2.5: the detached helper inherits the address and passes the key to close.
it('closes in a separate process with the encrypted environment', async () => {
  await start();
  vi.resetModules();
  const current = join(home, 'namespaces', 'mcp', 'run', 'default.pid');
  fs.mkdirSync(join(home, 'namespaces', 'mcp', 'run'), { recursive: true });
  fs.writeFileSync(current, '45678');
  const signal = vi.spyOn(process, 'kill').mockImplementation(() => {
    fs.unlinkSync(current);
    return true;
  });
  await (await import('../src/browser-client.js')).closeBrowserForGood();
  expect(signal).toHaveBeenCalledExactlyOnceWith(45678, 0);
  expect(calls).toEqual([expect.objectContaining({ [key]: secret, [namespace]: 'mcp' })]);
});

// Plan item 2.4: readable values replace matching entries, preserving both sites and partitions.
it('combines both files and retries identical content safely', async () => {
  write();
  await start();
  write();
  await start();
  expect(saved()).toEqual(state);
  const newer = { ...cookie, value: 'recent' };
  const partitioned = { ...cookie, partitionKey: 'https://b.test' };
  const other = { origin: 'https://b.test', localStorage: [] };
  const updated = { ...site, localStorage: [{ name: 'account', value: 'changed' }] };
  write({ cookies: [newer, partitioned], origins: [other, updated] });
  await start();
  expect(saved()).toEqual({ cookies: [newer, partitioned], origins: [updated, other] });
});

it('defers combining files while the encrypted browser is running', async () => {
  write();
  await start();
  const before = fs.readFileSync(encrypted);
  const newer = { ...state, cookies: [{ ...cookie, value: 'recent' }] };
  write(newer);
  const current = join(home, 'namespaces', 'mcp', 'run', 'default.pid');
  fs.mkdirSync(dirname(current), { recursive: true });
  fs.writeFileSync(current, String(process.pid));

  await start();
  expect(process.env[namespace]).toBe('mcp');
  expect(process.env[key]).toBe(secret);
  expect(fs.readFileSync(encrypted)).toEqual(before);
  expect(fs.readFileSync(plain, 'utf8')).toBe(JSON.stringify(newer));

  fs.unlinkSync(current);
  await start();
  expect(saved()).toEqual(newer);
  expect(fs.existsSync(plain)).toBe(false);
});

it('uses the original browser environment after combining fails', async () => {
  vi.resetModules();
  vi.stubEnv(namespace, '');
  write();
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected'); });

  const { execAgentBrowser } = await import('../src/browser-client.js');
  await execAgentBrowser(['get', 'url']);
  expect(process.env[namespace]).toBeUndefined();
  expect(calls.length).toBeGreaterThan(0);
  for (const env of calls) {
    expect(env).toMatchObject({ AGENT_BROWSER_SESSION: 'default', [namespace]: '' });
    expect(env[key]).toBeUndefined();
  }
  expect(fs.readFileSync(plain, 'utf8')).toBe(JSON.stringify(state));
});

// Plan item 2.4: an empty readable file beside a good encrypted one signs nobody out.
it('empty readable file beside a good encrypted one signs nobody out', async () => {
  write();
  await start();
  write({ cookies: [], origins: [] });
  await start();
  expect(saved()).toEqual(state);
  expect(fs.existsSync(plain)).toBe(false);
});

// Plan item 2.4: broken readable data stays untouched and is checked again.
it.each(['{', '{"cookies":[]}'])('broken readable file beside a good encrypted one signs nobody out and stays untouched (%#)', async broken => {
  write();
  await start();
  fs.writeFileSync(plain, broken);
  await start();
  expect(process.env[key]).toBe(secret);
  expect(saved()).toEqual(state);
  expect(fs.readFileSync(plain, 'utf8')).toBe(broken);
  write();
  await start();
  expect(fs.existsSync(plain)).toBe(false);
});

// Plan item 2.4: a broken file on its own allows a new encrypted sign-in.
it('keeps new sign-ins after a broken file', async () => {
  fs.writeFileSync(plain, '{');
  await start();
  expect(process.env[key]).toBe(secret);
  expect(fs.readFileSync(plain, 'utf8')).toBe('{');
  write();
  await start();
  expect(saved()).toEqual(state);
});

// Plan item 2.3: only authentication failure sets a file aside.
it('preserves the original encrypted bytes on a wrong key', async () => {
  write();
  await start();
  const bytes = fs.readFileSync(encrypted);
  vi.spyOn(Date, 'now').mockReturnValue(12345);
  await start('c'.repeat(64));
  expect(fs.readFileSync(encrypted + '.unreadable-' + Date.now())).toEqual(bytes);
  expect(process.env[key]).toBe('c'.repeat(64));
});

it('keeps using an authenticated file of an unexpected shape when there is no readable file', async () => {
  fs.mkdirSync(dirname(encrypted), { recursive: true });
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), nonce);
  const bytes = Buffer.concat([nonce, cipher.update('{"cookies":[]}'), cipher.final(), cipher.getAuthTag()]);
  fs.writeFileSync(encrypted, bytes);

  await start();
  expect(process.env[namespace]).toBe('mcp');
  expect(process.env[key]).toBe(secret);
  expect(fs.readFileSync(encrypted)).toEqual(bytes);
});

// Plan item 2.4: a crash can leave another process's scratch file beside a completed rename.
it('restarts after publication without touching an unrelated temporary file', async () => {
  write();
  await start();
  write();
  const unrelated = encrypted + '.unrelated';
  fs.writeFileSync(unrelated, 'other');
  const publish = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
    expect(String(from)).toMatch(/mcp-default\.json\.enc\..+/);
    expect(String(from)).not.toMatch(/\.json(\.enc)?$/);
    publish(from, to);
    throw new Error('interrupted after rename');
  });
  await start();
  expect(fs.existsSync(plain)).toBe(true);
  expect(saved()).toEqual(state);
  await start();
  expect(saved()).toEqual(state);
  expect(fs.readFileSync(unrelated, 'utf8')).toBe('other');
});

it.skipIf(process.platform === 'win32')('sets the encrypted file mode to 0600 under a restrictive umask', async () => {
  write();
  fs.mkdirSync(dirname(encrypted), { recursive: true });
  const previousUmask = process.umask(0o200);
  try {
    await start();
  } finally {
    process.umask(previousUmask);
  }
  expect(fs.statSync(encrypted).mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === 'win32')('sets an existing encrypted folder mode to 0700', async () => {
  write();
  fs.mkdirSync(dirname(encrypted), { recursive: true });
  fs.chmodSync(dirname(encrypted), 0o755);
  await start();
  expect(fs.statSync(dirname(encrypted)).mode & 0o777).toBe(0o700);
});

it.skipIf(process.platform === 'win32').each(['chmodSync', 'fchmodSync'] as const)(
  'keeps the readable file when %s fails and retries on restart', async operation => {
    write();
    const before = fs.readFileSync(plain);
    vi.spyOn(fs, operation).mockImplementationOnce(() => { throw new Error('injected'); });
    await start();
    vi.restoreAllMocks();
    expect(fs.readFileSync(plain).equals(before)).toBe(true);
    expect(fs.readdirSync(dirname(encrypted))).toEqual([]);
    await start();
    expect(fs.existsSync(plain)).toBe(false);
    expect(fs.existsSync(encrypted)).toBe(true);
  });

it('flushes the encrypted copy before renaming it and deleting the readable file', async () => {
  write();
  const flush = vi.spyOn(fs, 'fsyncSync');
  const publish = vi.spyOn(fs, 'renameSync');
  const remove = vi.spyOn(fs, 'rmSync');
  await start();
  expect(flush).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.any(String), encrypted);
  expect(remove).toHaveBeenCalledExactlyOnceWith(plain, { force: true });
  expect(flush.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
  expect(publish.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
});

it('uses encrypted sign-ins if the readable file is already gone after the rename', async () => {
  write();
  const publish = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
    publish(from, to);
    fs.unlinkSync(plain);
  });

  await start();
  expect(saved()).toEqual(state);
  expect(process.env[namespace]).toBe('mcp');
  expect(process.env[key]).toBe(secret);
});

// Plan item 2.4: publishing requires a verified owner-only copy.
it.each(['write', 'flush', 'read-back', 'compare', 'rename', 'delete', 'read', 'read encrypted', 'set aside', 'mkdir'])(
  'readable file stays unchanged when %s fails and next start finishes the move', async step => {
    if (['read encrypted', 'set aside'].includes(step)) {
      write();
      await start();
      if (step === 'set aside') fs.writeFileSync(encrypted, 'bad');
    }
    write();
    const fail = () => { throw new Error('injected'); };
    const read = fs.readFileSync;
    if (step === 'write') vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(fail);
    if (step === 'flush') vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fail);
    if (step === 'mkdir') vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(fail);
    if (step === 'delete') vi.spyOn(fs, 'rmSync').mockImplementationOnce(fail);
    if (step === 'rename' || step === 'set aside') vi.spyOn(fs, 'renameSync').mockImplementationOnce(fail);
    if (step.startsWith('read') || step === 'compare') {
      vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
        if (step === 'read' && file === plain || step === 'read encrypted' && file === encrypted) fail();
        if (String(file).startsWith(encrypted + '.')) {
          if (step === 'read-back') fail();
          if (step === 'compare') return Buffer.from('damaged');
        }
        return read(file, options);
      });
    }
    await start();
    vi.restoreAllMocks();
    expect(fs.readFileSync(plain, 'utf8')).toBe(JSON.stringify(state));
    expect(process.env[key]).toBeUndefined();
    expect(process.env[namespace]).toBeUndefined();
    if (step === 'flush') expect(fs.readdirSync(dirname(encrypted))).toEqual([]);
    await start();
    expect(saved()).toEqual(state);
    expect(fs.existsSync(plain)).toBe(false);
    if (process.platform !== 'win32') expect(fs.statSync(encrypted).mode & 0o777).toBe(0o600);
  });

// Plan item 2.1: the existing unencrypted setup works without a host key.
it('leaves a standalone browser alone', async () => {
  vi.resetModules();
  vi.stubEnv(input, undefined);
  write();
  await (await import('../src/saved-sign-ins.js')).useEncryptedSignIns();
  expect(process.env.AGENT_BROWSER_RESTORE_SAVE).toBeUndefined();
  expect(process.env[key]).toBeUndefined();
  expect(process.env[namespace]).toBeUndefined();
  expect(fs.existsSync(plain)).toBe(true);
});

// Plan item 2.1: respect each custom setting.
it.each(['AGENT_BROWSER_SESSION', 'AGENT_BROWSER_SESSION_NAME', key, namespace])('respects %s', async name => {
  vi.resetModules();
  vi.stubEnv(name, 'custom');
  write();
  await (await import('../src/saved-sign-ins.js')).useEncryptedSignIns();
  expect(process.env[name]).toBe('custom');
  expect(process.env[input]).toBeUndefined();
  expect(fs.existsSync(plain)).toBe(true);
});

// Plan item 2.1: only an exact lower-case key may reach the tool.
it.each(['locked', '', secret.toUpperCase(), secret + 'a', 'mistyped'])('never hands locked or malformed input to the tool (%#)', async value => {
  write();
  const log = vi.spyOn(console, 'error');
  await start(value);
  expect(process.env[key]).toBeUndefined();
  expect(process.env.AGENT_BROWSER_RESTORE_SAVE).toBe('never');
  expect(fs.existsSync(plain)).toBe(true);
  if (value !== 'locked') expect(log).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  if (value) expect(JSON.stringify(log.mock.calls)).not.toContain(value);
});

// Plan item 2.1: without a readable file, a locked store cannot overwrite encrypted data.
it('disables saving while locked without a readable file', async () => {
  write();
  await start();
  const before = fs.readFileSync(encrypted);
  await start('locked');
  expect(process.env.AGENT_BROWSER_RESTORE_SAVE).toBe('never');
  expect(process.env[key]).toBeUndefined();
  expect(fs.readFileSync(encrypted)).toEqual(before);
});

it('leaves saving alone when the key is locked and the old browser is still running', async () => {
  fs.writeFileSync(pid, String(process.pid));
  vi.resetModules();
  vi.stubEnv(input, 'locked');
  const { execAgentBrowser } = await import('../src/browser-client.js');
  vi.useFakeTimers();
  const command = execAgentBrowser(['get', 'url']);
  await vi.advanceTimersByTimeAsync(12_000);
  await command;

  expect(calls.length).toBeGreaterThan(0);
  for (const env of calls) {
    expect(env.AGENT_BROWSER_RESTORE_SAVE).toBeUndefined();
    expect(env[namespace]).toBe('');
    expect(env[input]).toBeUndefined();
  }
});
