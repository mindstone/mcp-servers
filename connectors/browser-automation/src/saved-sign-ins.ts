import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { SESSION_NAME } from './types.js';
import { runningDaemonPid, stopping } from './utils.js';

const SIGN_IN_NAMESPACE = 'mcp';
const session = z.object({
  cookies: z.array(z.object({ name: z.string(), domain: z.string(), path: z.string(), partitionKey: z.unknown() }).passthrough()),
  origins: z.array(z.object({ origin: z.string() }).passthrough()),
}).passthrough();

function read(file: string) {
  try { return fs.readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function migrate(key: Buffer) {
  const base = join(homedir(), '.agent-browser');
  const file = SESSION_NAME + '-default.json';
  const plain = join(base, 'sessions', file);
  const target = join(base, 'namespaces', SIGN_IN_NAMESPACE, 'state', 'sessions', file + '.enc');
  function open(bytes: Buffer) {
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(-16));
    return cipher.update(bytes.subarray(12, -16), undefined, 'utf8') + cipher.final('utf8');
  }

  const bytes = read(target);
  let previousText: string | undefined;
  if (bytes) {
    try { previousText = open(bytes); }
    catch { fs.renameSync(target, target + '.unreadable-' + Date.now()); }
  }
  const readable = read(plain);
  if (!readable) return;
  let current;
  try { current = session.parse(JSON.parse(readable.toString())); }
  catch { return console.error('Broken browser sign-in file left untouched.'); }
  const previous = previousText === undefined
    ? { cookies: [], origins: [] } : session.parse(JSON.parse(previousText));

  // A previous version may have saved only the sites visited since going back.
  const unique = <T>(items: T[], id: (item: T) => string) => [...new Map(items.map(item => [id(item), item])).values()];
  const data = JSON.stringify({
    ...previous, ...current,
    cookies: unique([...previous.cookies, ...current.cookies], c => JSON.stringify([c.name, c.domain, c.path, c.partitionKey])),
    origins: unique([...previous.origins, ...current.origins], o => o.origin),
  });
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const temp = target + '.' + randomUUID();
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  fs.chmodSync(dirname(target), 0o700);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // Read-back verifies the contents. The flush ensures they reach disk.
    if (open(fs.readFileSync(temp)) !== data) throw new Error('Sign-in verification failed');
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.rmSync(plain, { force: true });
}

let ready: Promise<void> | undefined;
export function useEncryptedSignIns() {
  return ready ??= prepare().catch(() => console.error('Could not move browser sign-ins. Trying again next start.'));
}

async function prepare() {
  const env = process.env;
  const secret = env.BROWSER_AUTOMATION_SIGN_IN_KEY;
  delete env.BROWSER_AUTOMATION_SIGN_IN_KEY;
  if (secret === undefined || env.AGENT_BROWSER_NAMESPACE || env.AGENT_BROWSER_SESSION ||
      env.AGENT_BROWSER_SESSION_NAME || env.AGENT_BROWSER_ENCRYPTION_KEY) return;
  // Let the server connect before doing any local file work.
  await setImmediate(undefined, { signal: stopping.signal });
  const deadline = Date.now() + 12_000;
  while (runningDaemonPid()) {
    if (Date.now() >= deadline) return console.error('Previous browser still running. Trying encryption again next start.');
    await delay(100, undefined, { signal: stopping.signal });
  }
  if (secret === 'locked' || !/^[0-9a-f]{64}$/.test(secret)) {
    if (secret !== 'locked') console.error('The browser sign-in key was malformed. Saving is disabled.');
    env.AGENT_BROWSER_RESTORE_SAVE = 'never';
    return;
  }
  env.AGENT_BROWSER_NAMESPACE = SIGN_IN_NAMESPACE;
  try {
    if (!runningDaemonPid()) migrate(createHash('sha256').update(secret).digest());
  } catch (error) {
    delete env.AGENT_BROWSER_NAMESPACE;
    throw error;
  }
  env.AGENT_BROWSER_ENCRYPTION_KEY = secret;
}
