import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { gmail_v1 } from 'googleapis';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountManager, initializeAccountModule } from '../src/modules/accounts/index.js';
import { FILE_READ_CAPABILITIES } from '../src/file-read-context.js';
import { GSuiteServer } from '../src/tools/server.js';
import { formatErrorResponse } from '../src/tools/error-envelope.js';
import { AttachmentRefusedError } from '../src/utils/apiError.js';
import { markMayHaveWritten } from '../src/utils/google-retry.js';
import logger from '../src/utils/logger.js';

const MB = 1024 * 1024;
const mailbox = 'alice@example.com';
const privateId = '<caller@example.com>';
const message = { email: mailbox, to: ['bob@example.com'], subject: 'Planning', body: 'See attached.' };
const missingFile = 'it couldn’t find the file to attach';

const gmail = vi.hoisted(() => ({
  getMessage: vi.fn(), send: vi.fn(), getDraft: vi.fn(), create: vi.fn(), update: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

vi.mock('../src/modules/gmail/index.js', async () => {
  const { EmailService } = await import('../src/modules/gmail/services/email.js');
  const { DraftService } = await import('../src/modules/gmail/services/draft.js');
  const { SearchService } = await import('../src/modules/gmail/services/search.js');
  const { GmailAttachmentService } = await import('../src/modules/gmail/services/attachment.js');
  const api = {
    users: {
      messages: { get: gmail.getMessage, send: gmail.send },
      drafts: { get: gmail.getDraft, create: gmail.create, update: gmail.update },
    },
  } as unknown as gmail_v1.Gmail;
  const email = new EmailService(new SearchService(), GmailAttachmentService.getInstance(), api);
  const drafts = new DraftService(GmailAttachmentService.getInstance());
  drafts.updateClient(api);
  return {
    getGmailService: () => ({
      initialize: async () => {},
      getMessage: email.getMessage.bind(email),
      sendEmail: email.sendEmail.bind(email),
      manageDraft: drafts.manageDraft.bind(drafts),
    }),
  };
});

describe('attachments refused before Gmail', () => {
  let client: Client;
  let server: Server;
  let workspace: string;
  let outside: string;

  beforeAll(async () => {
    const initialize = vi.spyOn(AccountManager.prototype, 'initialize').mockResolvedValue(undefined);
    await initializeAccountModule();
    initialize.mockRestore();
  });

  beforeEach(async () => {
    vi.spyOn(AccountManager.prototype, 'authMode', 'get').mockReturnValue('bridge');
    vi.spyOn(AccountManager.prototype, 'getCurrentAccountEmail').mockResolvedValue(mailbox);
    vi.spyOn(AccountManager.prototype, 'withTokenRenewal').mockImplementation(async (_email, operation) => operation());
    const draft = { data: { id: 'draft-1', message: { id: 'message-2', threadId: 'thread-1' } } };
    gmail.getMessage.mockReset().mockResolvedValue({ data: { id: 'message-1', threadId: 'thread-1', payload: { headers: [] } } });
    gmail.send.mockReset().mockResolvedValue({ data: { id: 'sent-1', threadId: 'thread-1' } });
    for (const drafts of [gmail.getDraft, gmail.create, gmail.update]) drafts.mockReset().mockResolvedValue(draft);
    for (const log of [logger.debug, logger.info, logger.warn, logger.error]) vi.mocked(log).mockClear();
    vi.mocked(readFileSync).mockClear();

    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'gmail-refusal-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'gmail-outside-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);

    server = (new GSuiteServer() as unknown as { server: Server }).server;
    client = new Client({ name: 'gmail-refusal-test', version: '1.0.0' }, { capabilities: FILE_READ_CAPABILITIES });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({
      name, arguments: args, _meta: { 'files/readMode': { version: 1, mode: 'standalone' } },
    });
    const [block] = result.content as { type: string; text: string }[];
    return { isError: result.isError, body: JSON.parse(block.text) as Record<string, unknown> };
  }

  /** A sparse file, so a large one costs nothing to make. */
  function file(name: string, bytes: number, folder = workspace) {
    const path = join(folder, name);
    writeFileSync(path, '');
    truncateSync(path, bytes);
    return path;
  }

  const gmailCalls = () => Object.values(gmail).reduce((total, call) => total + call.mock.calls.length, 0);
  const logged = () => JSON.stringify([logger.debug, logger.info, logger.warn, logger.error]
    .flatMap(log => vi.mocked(log).mock.calls)
    .map(entry => entry.map(value => (value instanceof Error ? value.message : value))));

  const writes = [
    ['create_workspace_draft', { ...message, reply_to_message_id: 'message-1' }],
    ['update_workspace_draft', { ...message, draft_id: 'draft-1' }],
    ['update_workspace_draft', { ...message, draft_id: 'draft-1', reply_to_message_id: 'message-1' }],
    ['send_workspace_email', { ...message, reply_to_message_id: 'message-1' }],
  ] as const;

  const refusals: [string, () => Record<string, unknown>, string][] = [
    ['a missing file', () => ({ path: join(workspace, 'absent.pdf') }), missingFile],
    ['a file in a missing folder', () => ({ path: join(workspace, 'absent', 'plan.pdf') }), missingFile],
    ['a 60 MB file', () => ({ path: file('film.mp4', 60 * MB) }), 'the attachment is 60 MB, over Gmail’s 25 MB limit'],
    ['a file one byte over', () => ({ path: file('film.mp4', 25 * MB + 1) }), 'the attachment is 25.1 MB, over Gmail’s 25 MB limit'],
    ['a large file described as small', () => ({ path: file('film.mp4', 60 * MB), size: 10 }), 'the attachment is 60 MB, over Gmail’s 25 MB limit'],
    ['26 MB of inline content', () => ({ name: 'film.mp4', content: Buffer.alloc(26 * MB).toString('base64') }), 'the attachment is 26 MB, over Gmail’s 25 MB limit'],
    ['a folder', () => { mkdirSync(join(workspace, 'plans')); return { path: join(workspace, 'plans') }; }, 'the attachment isn’t a file'],
    ['a symbolic link', () => { symlinkSync(file('real.pdf', 4), join(workspace, 'link.pdf')); return { path: join(workspace, 'link.pdf') }; }, 'the attachment is a link to another file'],
    ['a file outside the folder', () => ({ path: file('private.pdf', 4, outside) }), 'the attachment is outside the folder files can be attached from'],
  ];

  describe.each(writes)('%s %j', (tool, args) => {
    it.each(refusals)('refuses %s before any Gmail call and says nothing changed', async (_label, attachment, reason) => {
      const { isError, body } = await callTool(tool, { ...args, attachments: [attachment()] });

      expect(isError).toBe(true);
      expect(gmailCalls()).toBe(0);
      expect(body).toMatchObject({
        success: false, refused: true, nothingChanged: true, refusedArguments: ['attachments'],
        error: reason, ok: false, code: 'INVALID_ARGUMENTS',
      });
      expect(body.action_required).toEqual(expect.any(String));
      for (const privateText of [workspace, outside, mailbox]) {
        expect(body.error).not.toContain(privateText);
        expect(logged()).not.toContain(privateText);
      }
    });
  });

  it('judges the size of the opened file without reading it', async () => {
    const path = file('film.mp4', 60 * MB);
    vi.mocked(readFileSync).mockClear();
    await callTool('create_workspace_draft', { ...message, attachments: [{ path }] });
    expect(vi.mocked(readFileSync).mock.calls.filter(([target]) => typeof target === 'number')).toEqual([]);
  });

  it('attaches a file of exactly 25 MB and ignores a larger size the caller gives', async () => {
    const { isError, body } = await callTool('create_workspace_draft', {
      ...message,
      attachments: [{ path: file('film.mp4', 25 * MB) }, { name: 'note.txt', content: 'aGVsbG8=', size: 60 * MB }],
    });
    expect(isError).toBeFalsy();
    expect(gmail.create).toHaveBeenCalledOnce();
    expect(JSON.stringify(body)).toContain(`"size":${25 * MB}`);
    expect(JSON.stringify(body)).not.toContain(`"size":${60 * MB}`);
  });

  it('checks an attachment once, so a rerun after sign-in is renewed cannot refuse it late', async () => {
    const path = file('plan.pdf', 4);
    vi.spyOn(AccountManager.prototype, 'withTokenRenewal').mockImplementation(async (_email, operation) => {
      await operation();
      rmSync(path);
      return operation();
    });
    for (const [tool, args] of writes) {
      file('plan.pdf', 4);
      expect((await callTool(tool, { ...args, attachments: [{ path }] })).isError).toBeFalsy();
    }
  });

  it.each([
    ['the workspace folder is not set', () => vi.stubEnv('MCP_WORKSPACE_PATH', '')],
    ['the workspace folder is gone', () => vi.stubEnv('MCP_WORKSPACE_PATH', join(outside, 'gone'))],
  ])('does not blame the file when %s', async (_label, arrange) => {
    vi.stubEnv('WORKSPACE_BASE_PATH', '');
    arrange();
    const { isError, body } = await callTool('create_workspace_draft', { ...message, attachments: [{ path: file('plan.pdf', 4) }] });
    expect(isError).toBe(true);
    expect(body).not.toHaveProperty('refused');
    expect(JSON.stringify(body)).toContain('MCP_WORKSPACE_PATH');
  });

  it('does not mark a refusal of the older nested attachments', async () => {
    const { isError, body } = await callTool('manage_workspace_draft', {
      email: mailbox, action: 'create',
      data: { to: message.to, subject: message.subject, body: message.body, attachments: [{ path: file('private.pdf', 4, outside) }] },
    });
    expect(isError).toBe(true);
    expect(body.action_required).toContain('Attachment path must be within the workspace directory.');
    for (const mark of ['success', 'refused', 'nothingChanged', 'refusedArguments']) expect(body).not.toHaveProperty(mark);
  });

  describe('an approved send', () => {
    const reply = { ...message, subject: 'Re: Planning', reply_to_message_id: 'message-1', expected_thread_id: 'thread-1' };
    beforeEach(() => {
      gmail.getMessage.mockResolvedValue({ data: { id: 'message-1', threadId: 'thread-1', payload: { headers: [
        { name: 'Subject', value: 'Planning' }, { name: 'Message-ID', value: '<parent@example.com>' },
      ] } } });
    });

    it.each([
      ['an approved file that is gone', () => ({
        path: join(workspace, 'absent.pdf'), name: 'absent.pdf', expected_sha256: createHash('sha256').digest('hex'),
      })],
      ['an ordinary file outside the folder', () => ({ path: file('private.pdf', 4, outside) })],
      ['an ordinary file that is too big', () => ({ path: file('film.mp4', 60 * MB) })],
    ])('still checks the reply first and does not mark a refusal of %s', async (_label, attachment) => {
      const { isError, body } = await callTool('send_workspace_email', { ...reply, attachments: [attachment()] });
      expect(isError).toBe(true);
      expect(gmail.getMessage).toHaveBeenCalledOnce();
      expect(gmail.send).not.toHaveBeenCalled();
      for (const mark of ['refused', 'nothingChanged', 'refusedArguments']) expect(body).not.toHaveProperty(mark);
    });
  });

  it.each(writes)('keeps addresses and raw error text out of the logs when a lookup fails: %s %j', async (tool, args) => {
    const raw = Object.assign(new Error('secret-detail for alice@example.com'), { response: { status: 500 } });
    gmail.getMessage.mockRejectedValue(raw);
    gmail.getDraft.mockRejectedValue(raw);
    const withPrivateIds = {
      ...args,
      ...('reply_to_message_id' in args ? { reply_to_message_id: privateId } : {}),
      ...('draft_id' in args ? { draft_id: privateId } : {}),
    };
    expect((await callTool(tool, withPrivateIds)).isError).toBeFalsy();
    expect(logger.warn).toHaveBeenCalled();
    expect(logged()).not.toMatch(/secret-detail|@example\.com/);
    expect(logged()).toContain('status 500');
  });

  it('keeps raw error text out of the log when the original message is not found', async () => {
    gmail.getMessage.mockRejectedValue(Object.assign(new Error('secret-detail for alice@example.com'), { response: { status: 404 } }));
    expect((await callTool('create_workspace_draft', { ...message, reply_to_message_id: privateId })).isError).toBeFalsy();
    expect(logger.warn).toHaveBeenCalled();
    expect(logged()).not.toMatch(/secret-detail|@example\.com/);
    expect(logger.warn).toHaveBeenCalledWith({ status: 404 }, 'getMessage failed; treating as not found');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('original message not found'));
  });

  it.each([
    ['create_workspace_draft', message],
    ['update_workspace_draft', { ...message, draft_id: privateId }],
  ])('keeps raw error text out of the log when Gmail refuses %s', async (tool, args) => {
    const raw = Object.assign(new Error('secret-detail for alice@example.com'), { response: { status: 400 } });
    gmail.create.mockRejectedValue(raw);
    gmail.update.mockRejectedValue(raw);
    expect((await callTool(tool, args)).isError).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
    expect(logged()).not.toMatch(/secret-detail|@example\.com/);
    expect(logged()).toContain('status 400');
  });

  it('drops the marks when the request may already have written', () => {
    const refusal = new AttachmentRefusedError(missingFile, 'Attachment file was not found.');
    expect(formatErrorResponse(refusal)).toMatchObject({ refused: true, nothingChanged: true });
    markMayHaveWritten(refusal);
    const response = formatErrorResponse(refusal);
    for (const mark of ['refused', 'nothingChanged', 'refusedArguments']) expect(response).not.toHaveProperty(mark);
  });
});
