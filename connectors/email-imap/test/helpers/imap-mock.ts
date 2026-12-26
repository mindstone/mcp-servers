/**
 * Mock factory for imapflow module.
 *
 * Creates a mock ImapFlow class that simulates IMAP operations
 * without connecting to a real server.
 */

import { vi } from 'vitest';

export interface MockMailboxEntry {
  path: string;
  specialUse?: string;
  status?: { messages?: number; unseen?: number };
}

export interface MockMessageData {
  uid: number;
  envelope?: {
    subject?: string;
    from?: Array<{ name?: string; address?: string }>;
    to?: Array<{ name?: string; address?: string }>;
    date?: Date;
    messageId?: string;
  };
  flags?: Set<string>;
  bodyStructure?: {
    type: string;
    part?: string;
    childNodes?: Array<{
      type: string;
      part?: string;
      disposition?: string;
      dispositionParameters?: { filename?: string };
      parameters?: { name?: string };
      size?: number;
      childNodes?: unknown[];
    }>;
  };
  /**
   * Optional per-part body content. Keys are part identifiers (e.g. "1", "2");
   * values are the raw text/html that download() should return for that part.
   * If unset for a given part, download() falls back to a generic placeholder.
   */
  bodyByPart?: Record<string, string>;
  /** download() `meta` for a part, as imapflow reports it (encoded size, flowed, charset). */
  metaByPart?: Record<string, { expectedSize?: number; flowed?: boolean; charset?: string }>;
}

export interface ImapMockOptions {
  mailboxes?: MockMailboxEntry[];
  messages?: MockMessageData[];
  /** If set, connect() throws */
  connectError?: string;
  /** If set, search() returns these UIDs */
  searchUids?: number[];
  /** If set, messageMove() throws with this message */
  moveError?: string;
  /** If set, messageCopy() throws with this message */
  copyError?: string;
  /** If true, messageCopy() returns a uidMap missing the first requested UID */
  copyPartialUidMap?: boolean;
}

/**
 * Creates mock for the imapflow module.
 */
export function createImapMock(options: ImapMockOptions = {}) {
  const {
    mailboxes = [
      { path: 'INBOX', specialUse: '\\Inbox', status: { messages: 10, unseen: 3 } },
      { path: 'Sent', specialUse: '\\Sent', status: { messages: 5, unseen: 0 } },
      { path: 'Drafts', specialUse: '\\Drafts', status: { messages: 2, unseen: 0 } },
      { path: 'Trash', specialUse: '\\Trash', status: { messages: 1, unseen: 0 } },
    ],
    messages = [],
    connectError,
    searchUids,
    moveError,
    copyError,
    copyPartialUidMap,
  } = options;

  const constructorCalls: unknown[][] = [];
  /**
   * Live move/copy behavior — tests may flip these between tool calls to
   * exercise fallback paths within a single test file.
   */
  const behavior = { moveError, copyError, copyPartialUidMap };
  /** Invocation counters shared across all mock instances of this factory. */
  const calls = {
    messageMove: 0,
    messageCopy: 0,
    messageFlagsAdd: 0,
    messageDelete: 0,
    mailboxCreate: 0,
    mailboxRename: 0,
    mailboxDelete: 0,
  };
  /** Flag arguments seen by messageFlagsAdd/messageFlagsRemove, in order. */
  const flagsCalls: string[][] = [];
  /** Options passed to download(), in order. */
  const downloadOpts: Array<{ maxBytes?: number }> = [];
  /** Mailbox paths seen by getMailboxLock, in order. */
  const mailboxLocks: string[] = [];
  /** Operands seen by status/mailboxCreate/mailboxRename/mailboxDelete, in order. */
  const mailboxOps: Array<{ op: string; args: string[] }> = [];

  class MockImapFlow {
    usable = true;
    mailbox: { path: string; uidValidity: bigint } | null = null;

    constructor(...args: unknown[]) {
      constructorCalls.push(args);
    }

    async connect() {
      if (connectError) {
        throw new Error(connectError);
      }
    }

    async logout() {
      this.usable = false;
    }

    close() {
      this.usable = false;
    }

    async noop() {}

    async list(_opts?: unknown) {
      return mailboxes.map((mb) => ({
        path: mb.path,
        specialUse: mb.specialUse,
        status: mb.status,
      }));
    }

    async status(mailboxPath: string, _opts?: unknown) {
      mailboxOps.push({ op: 'status', args: [mailboxPath] });
      const mb = mailboxes.find(
        (m) => m.path.toLowerCase() === mailboxPath.toLowerCase(),
      );
      return {
        messages: mb?.status?.messages ?? 0,
        unseen: mb?.status?.unseen ?? 0,
      };
    }

    async getMailboxLock(mailboxPath: string) {
      mailboxLocks.push(mailboxPath);
      this.mailbox = {
        path: mailboxPath,
        uidValidity: BigInt(1),
      };
      return {
        release: vi.fn(),
      };
    }

    async search(criteria: unknown, _opts?: unknown): Promise<number[] | false> {
      const baseUids = searchUids ?? messages.map((m) => m.uid);
      const filter = (criteria ?? {}) as {
        seen?: boolean;
        from?: string;
        subject?: string;
        since?: Date;
        before?: Date;
      };
      const hasFilters =
        filter.seen !== undefined ||
        filter.from !== undefined ||
        filter.subject !== undefined ||
        filter.since !== undefined ||
        filter.before !== undefined;
      if (!hasFilters) {
        return baseUids;
      }
      return messages
        .filter((m) => {
          if (!baseUids.includes(m.uid)) return false;
          if (filter.seen !== undefined) {
            const isSeen = m.flags?.has('\\Seen') ?? false;
            if (isSeen !== filter.seen) return false;
          }
          if (filter.from !== undefined) {
            const fromText = (m.envelope?.from ?? [])
              .map((a) => `${a.name ?? ''} ${a.address ?? ''}`)
              .join(' ')
              .toLowerCase();
            if (!fromText.includes(filter.from.toLowerCase())) return false;
          }
          if (filter.subject !== undefined) {
            const subjectText = (m.envelope?.subject ?? '').toLowerCase();
            if (!subjectText.includes(filter.subject.toLowerCase())) return false;
          }
          const date = m.envelope?.date;
          if (filter.since !== undefined) {
            // Instant comparison (real IMAP is day-granular; the mock keeps
            // tests timezone-deterministic).
            if (!date || date < filter.since) return false;
          }
          if (filter.before !== undefined) {
            if (!date || date >= filter.before) return false;
          }
          return true;
        })
        .map((m) => m.uid);
    }

    fetch(_uids: number | number[], _opts?: unknown, _extraOpts?: unknown) {
      const uidsArr = Array.isArray(_uids) ? _uids : [_uids];
      const matchedMessages = messages.filter((m) => uidsArr.includes(m.uid));

      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            async next() {
              if (i < matchedMessages.length) {
                const msg = matchedMessages[i++]!;
                return {
                  done: false as const,
                  value: {
                    uid: msg.uid,
                    envelope: msg.envelope,
                    flags: msg.flags ?? new Set<string>(),
                    bodyStructure: msg.bodyStructure,
                  },
                };
              }
              return { done: true as const, value: undefined };
            },
          };
        },
      };
    }

    async fetchOne(uid: number, _opts?: unknown, _extraOpts?: unknown) {
      const msg = messages.find((m) => m.uid === uid);
      if (!msg) return null;
      return {
        uid: msg.uid,
        envelope: msg.envelope,
        flags: msg.flags ?? new Set<string>(),
        bodyStructure: msg.bodyStructure,
      };
    }

    async download(uid: number, part: string, opts?: { maxBytes?: number }) {
      const { Readable } = await import('node:stream');
      downloadOpts.push(opts ?? {});
      const msg = messages.find((m) => m.uid === uid);
      const body = Buffer.from(msg?.bodyByPart?.[part] ?? 'Test email body content');
      // Like imapflow, `maxBytes` caps the decoded content and stops there.
      const content = opts?.maxBytes !== undefined ? body.subarray(0, opts.maxBytes) : body;
      return {
        meta: msg?.metaByPart?.[part] ?? { expectedSize: body.length },
        content: Readable.from([content]),
      };
    }

    async messageMove(uids: number[], _destination: string, _opts?: unknown) {
      calls.messageMove += 1;
      if (behavior.moveError) {
        throw new Error(behavior.moveError);
      }
      return { uidMap: new Map(uids.map((uid) => [uid, uid + 1000])) };
    }

    async messageCopy(uids: number[], _destination: string, _opts?: unknown) {
      calls.messageCopy += 1;
      if (behavior.copyError) {
        throw new Error(behavior.copyError);
      }
      const mappedUids = behavior.copyPartialUidMap ? uids.slice(1) : uids;
      return { uidMap: new Map(mappedUids.map((uid) => [uid, uid + 1000])) };
    }

    async messageFlagsAdd(_uids: number[], flags: string[], _opts?: unknown) {
      calls.messageFlagsAdd += 1;
      flagsCalls.push([...flags]);
      return true;
    }

    async messageFlagsRemove(_uids: number[], flags: string[], _opts?: unknown) {
      flagsCalls.push([...flags]);
      return true;
    }

    async messageDelete(_uids: number[], _opts?: unknown) {
      calls.messageDelete += 1;
      return true;
    }

    async append(_mailbox: string, _rawMessage: Buffer, _flags?: string[]) {
      return { uid: 999 };
    }

    async mailboxCreate(mailbox: string) {
      calls.mailboxCreate += 1;
      mailboxOps.push({ op: 'create', args: [mailbox] });
      return true;
    }

    async mailboxRename(oldPath: string, newPath: string) {
      calls.mailboxRename += 1;
      mailboxOps.push({ op: 'rename', args: [oldPath, newPath] });
      return true;
    }

    async mailboxDelete(mailbox: string) {
      calls.mailboxDelete += 1;
      mailboxOps.push({ op: 'delete', args: [mailbox] });
      return true;
    }

    on(_event: string, _handler: (...args: unknown[]) => void) {
      // no-op for mock
    }
  }

  return {
    MockImapFlow,
    constructorCalls,
    calls,
    flagsCalls,
    downloadOpts,
    mailboxLocks,
    mailboxOps,
    behavior,
  };
}
