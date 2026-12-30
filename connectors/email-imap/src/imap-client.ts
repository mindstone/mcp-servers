import { ImapFlow, type MailboxLockObject } from 'imapflow';
import type { ImapClientConfig } from './types.js';
import { failedMailSignIn, runMailSignInProbe, type MailSignInCheck } from './mail-sign-in.js';

let config: ImapClientConfig | null = null;
let client: ImapFlow | null = null;
let connectPromise: Promise<ImapFlow> | null = null;
const uidValidityByMailbox = new Map<string, bigint>();
let signalHandlersRegistered = false;

function normalizeMailboxName(mailbox: string): string {
  return mailbox.toUpperCase() === 'INBOX' ? 'INBOX' : mailbox;
}

function sameConfig(a: ImapClientConfig, b: ImapClientConfig): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.tls === b.tls &&
    a.user === b.user &&
    a.pass === b.pass
  );
}

function registerSignalHandlers(): void {
  if (signalHandlersRegistered) {
    return;
  }
  signalHandlersRegistered = true;

  const handleShutdown = (): void => {
    void cleanup();
  };

  process.once('SIGTERM', handleShutdown);
  process.once('SIGINT', handleShutdown);
}

/**
 * Initialize IMAP client with the given configuration.
 * If the config is the same as the current one, this is a no-op.
 * Otherwise, cleans up the existing connection before applying new config.
 */
export async function initImap(nextConfig: ImapClientConfig): Promise<void> {
  registerSignalHandlers();

  if (config && sameConfig(config, nextConfig)) {
    return;
  }

  await cleanup();
  config = { ...nextConfig };
}

function makeImapClient(settings: ImapClientConfig, requireEncryptedSignIn = false): ImapFlow {
  return new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.tls,
    doSTARTTLS: requireEncryptedSignIn && !settings.tls ? true : undefined,
    tls: requireEncryptedSignIn ? { rejectUnauthorized: true } : undefined,
    auth: {
      user: settings.user,
      pass: settings.pass,
    },
    logger: false,
  });
}

export async function checkImapSignIn(): Promise<MailSignInCheck> {
  const saved = config;
  if (!saved) return failedMailSignIn('authentication_unavailable');
  return runMailSignInProbe(() => makeImapClient(saved, true), (probe) => new Promise<MailSignInCheck>((resolve, reject) => {
    probe.on('error', reject);
    void probe.connect().then(() => {
      // ImapFlow marks PREAUTH and password sessions as authenticated. Its
      // mechanism map marks an entry true only after successful authentication.
      const { authCapabilities } = probe as ImapFlow & { authCapabilities?: ReadonlyMap<string, boolean> };
      resolve(authCapabilities instanceof Map && [...authCapabilities.values()].some(used => used === true)
        ? { status: 'verified' }
        : failedMailSignIn('authentication_unavailable'));
    }, reject);
  }));
}

async function createConnection(): Promise<ImapFlow> {
  if (!config) {
    throw new Error('IMAP client is not initialized');
  }
  const nextClient = makeImapClient(config);
  await nextClient.connect();

  nextClient.on('close', () => {
    if (client === nextClient) {
      client = null;
    }
  });

  client = nextClient;
  return nextClient;
}

/**
 * Get an active IMAP connection, reconnecting if necessary.
 */
export async function getConnection(): Promise<ImapFlow> {
  if (connectPromise) {
    return connectPromise;
  }

  if (client && client.usable) {
    try {
      await client.noop();
      return client;
    } catch {
      try {
        client.close();
      } catch {
        // ignore close errors
      }
      client = null;
    }
  }

  connectPromise = createConnection().finally(() => {
    connectPromise = null;
  });

  return connectPromise;
}

/**
 * Acquire a mailbox lock, validating UID validity hasn't changed.
 */
export async function getMailboxLock(mailbox: string): Promise<MailboxLockObject> {
  const connection = await getConnection();
  const lock = await connection.getMailboxLock(mailbox);

  try {
    const openedMailbox = connection.mailbox;
    if (openedMailbox) {
      const mailboxName = normalizeMailboxName(openedMailbox.path);
      const previousUidValidity = uidValidityByMailbox.get(mailboxName);
      const currentUidValidity = openedMailbox.uidValidity;

      if (
        previousUidValidity !== undefined &&
        previousUidValidity !== currentUidValidity
      ) {
        throw new Error('Mailbox was reorganized, please re-search');
      }

      uidValidityByMailbox.set(mailboxName, currentUidValidity);
    }

    return lock;
  } catch (error) {
    lock.release();
    throw error;
  }
}

/**
 * Clean up the IMAP connection and reset state.
 */
export async function cleanup(): Promise<void> {
  const activeClient = client;
  client = null;
  connectPromise = null;
  uidValidityByMailbox.clear();

  if (!activeClient) {
    return;
  }

  try {
    if (activeClient.usable) {
      await activeClient.logout();
    } else {
      activeClient.close();
    }
  } catch {
    try {
      activeClient.close();
    } catch {
      // ignore close errors
    }
  }
}
