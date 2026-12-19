import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { gmail_v1 } from 'googleapis';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountManager, initializeAccountModule } from '../src/modules/accounts/index.js';
import { FILE_READ_CAPABILITIES, type FileReadContext } from '../src/file-read-context.js';
import { GSuiteServer } from '../src/tools/server.js';

const mailbox = 'alice@example.com';
const threadId = 'thread-1';
const parentId = 'message-1';
const body = '\n  [yes] **Thursday** café\n\nThanks.  \n';
const reply = {
  email: mailbox,
  to: ['bob@example.com'],
  subject: 'Re: Planning',
  body,
  reply_to_message_id: parentId,
};
const verifiedReply = { ...reply, expected_thread_id: threadId };

const parentHeaders = [
  { name: 'Subject', value: 'Planning' },
  { name: 'Message-ID', value: '<parent@example.com>' },
  { name: 'References', value: '<earlier@example.com>' },
];
const parent = { id: parentId, threadId, payload: { headers: parentHeaders } };
const { get, send } = vi.hoisted(() => ({
  get: vi.fn<(request: gmail_v1.Params$Resource$Users$Messages$Get) => Promise<{ data: gmail_v1.Schema$Message }>>(),
  send: vi.fn<(request: gmail_v1.Params$Resource$Users$Messages$Send) => Promise<{ data: gmail_v1.Schema$Message }>>(),
}));

vi.mock('../src/modules/gmail/index.js', async () => {
  const { EmailService } = await import('../src/modules/gmail/services/email.js');
  const { SearchService } = await import('../src/modules/gmail/services/search.js');
  const { GmailAttachmentService } = await import('../src/modules/gmail/services/attachment.js');
  const api = { users: { messages: { get, send } } } as unknown as gmail_v1.Gmail;
  const service = new EmailService(new SearchService(), GmailAttachmentService.getInstance(), api);
  return {
    getGmailService: () => ({
      initialize: async () => {},
      getMessage: service.getMessage.bind(service),
      sendEmail: service.sendEmail.bind(service),
    }),
  };
});

describe('send_workspace_email verification', () => {
  let client: Client;
  let server: Server;
  let workspace: string | undefined;

  beforeAll(async () => {
    const initialize = vi.spyOn(AccountManager.prototype, 'initialize').mockResolvedValue(undefined);
    await initializeAccountModule();
    initialize.mockRestore();
  });

  beforeEach(async () => {
    // A connected (bridge) connector: the server refuses every tool but the account list when unconfigured.
    vi.spyOn(AccountManager.prototype, 'authMode', 'get').mockReturnValue('bridge');
    vi.spyOn(AccountManager.prototype, 'getCurrentAccountEmail').mockResolvedValue(mailbox);
    vi.spyOn(AccountManager.prototype, 'withTokenRenewal').mockImplementation(async (_email, operation) => operation());
    get.mockReset().mockResolvedValue({ data: parent });
    send.mockReset().mockResolvedValue({ data: { id: 'sent-1', threadId } });
    server = (new GSuiteServer() as unknown as { server: Server }).server;
    client = new Client({ name: 'gmail-reply-test', version: '1.0.0' }, { capabilities: FILE_READ_CAPABILITIES });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    vi.unstubAllEnvs();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    workspace = undefined;
    vi.restoreAllMocks();
  });

  const standalone = { version: 1, mode: 'standalone' } as const;
  const sendEmail = (args: Record<string, unknown>, readMode: FileReadContext = standalone) =>
    client.callTool({ name: 'send_workspace_email', arguments: args, _meta: { 'files/readMode': readMode } });

  function localAttachment(name: string, bytes: Buffer) {
    workspace ??= realpathSync(mkdtempSync(join(tmpdir(), 'gmail-send-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
    const path = join(workspace, name);
    writeFileSync(path, bytes);
    return { path, name, expected_sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  function authorize(...paths: { path: string; canonicalPath?: string }[]): FileReadContext {
    return {
      version: 1,
      mode: 'central',
      reads: paths.map(({ path, canonicalPath }, index) => ({
        location: ['attachments', index, 'path'],
        rawPath: path,
        canonicalPath: canonicalPath ?? path,
      })),
    };
  }

  it('advertises the optional constraint and keeps permission and file metadata on the live tool', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(tool => tool.name === 'send_workspace_email');
    expect(tool?.inputSchema.properties?.expected_thread_id).toMatchObject({ type: 'string', minLength: 1 });
    expect(tool?.inputSchema.required).not.toContain('expected_thread_id');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tool?._meta?.['files/readInputs']).toMatchObject({ version: 1 });
  });

  it.each([
    ['missing parent', () => get.mockResolvedValue({ data: {} })],
    ['Gmail returned 404', () => get.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }))],
    ['parent lookup error', () => get.mockRejectedValue(new Error('Read failed'))],
    ['stale parent identity', () => get.mockResolvedValue({ data: { ...parent, id: 'other-message' } })],
    ['stale thread identity', () => get.mockResolvedValue({ data: { ...parent, threadId: 'other-thread' } })],
    ['missing reply header', () => get.mockResolvedValue({ data: { ...parent, payload: { headers: [parentHeaders[0], parentHeaders[2]] } } })],
    ['malformed reply header', () => get.mockResolvedValue({ data: { ...parent, payload: { headers: [parentHeaders[0], { name: 'Message-ID', value: 'invalid' }] } } })],
    ['unavailable subject', () => get.mockResolvedValue({ data: { ...parent, payload: { headers: parentHeaders.slice(1) } } })],
    ['different subject', () => get.mockResolvedValue({ data: { ...parent, payload: { headers: [{ name: 'Subject', value: 'Other topic' }, ...parentHeaders.slice(1)] } } })],
  ] as const)('reports nonexecution for %s', async (_label, arrange) => {
    arrange();
    const result = await sendEmail(verifiedReply);
    expect(get).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: 'Email was not sent. Gmail could not verify the reply in the requested thread.',
        resolution: 'Email was not sent. Gmail could not verify the reply in the requested thread. Check the intended thread and reply message before sending again.',
        status: 'not_executed',
        code: 'reply_target_unverified',
      },
      content: [{ text: expect.stringContaining('Email was not sent.') }],
    });
  });

  it.each([
    { ...verifiedReply, reply_to_message_id: undefined },
    { ...verifiedReply, reply_to_message_id: true },
    { ...verifiedReply, expected_thread_id: '' },
    { ...verifiedReply, expected_thread_id: 123 },
  ])('refuses incomplete or malformed constraint arguments before looking up the parent', async args => {
    const result = await sendEmail(args);
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: 'Email was not sent. Use a valid expected_thread_id and reply_to_message_id.',
        resolution: 'Email was not sent. Use a valid expected_thread_id and reply_to_message_id.',
        status: 'not_executed',
        code: 'reply_target_unverified',
      },
    });
  });

  it('refuses the constraint on the compose tool', async () => {
    const result = await client.callTool({
      name: 'compose_workspace_email', arguments: verifiedReply, _meta: { 'files/readMode': standalone },
    });
    expect(result.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('still enforces the sender account', async () => {
    const result = await sendEmail({ ...verifiedReply, email: 'another@example.com' });
    expect(result.isError).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves rate-limit errors and performs no send on lookup failure', async () => {
    get.mockRejectedValue(Object.assign(new Error('Too many requests'), { status: 429 }));
    const result = await sendEmail(verifiedReply);
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/rate limit/i) }] });
    expect(result.structuredContent).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the literal reply and returns the Gmail receipt for its thread', async () => {
    const result = await sendEmail(verifiedReply);
    expect(get).toHaveBeenCalledWith(expect.objectContaining({
      id: parentId,
      format: 'metadata',
      metadataHeaders: expect.arrayContaining(['Message-ID', 'References', 'Subject']),
    }));
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(request).toMatchObject({ userId: 'me', requestBody: { threadId } });
    const mime = Buffer.from(request.requestBody?.raw ?? '', 'base64url').toString('utf8');
    expect(mime).toContain('In-Reply-To: <parent@example.com>\r\n');
    expect(mime).toContain('References: <earlier@example.com> <parent@example.com>\r\n');
    expect(mime).toContain('Subject: Re: Planning\r\n');
    const encodedBody = mime.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0];
    expect(Buffer.from(encodedBody, 'base64').toString('utf8')).toBe(body);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ messageId: 'sent-1', threadId });
  });

  it('threads a verified reply onto a parent with a few references', async () => {
    const references = '<first@example.com> <second@example.com>\r\n <third@example.com>';
    get.mockResolvedValue({ data: { ...parent, payload: { headers: [...parentHeaders.slice(0, 2), { name: 'References', value: references }] } } });
    const result = await sendEmail(verifiedReply);
    expect(result.isError).toBeUndefined();
    const mime = Buffer.from(send.mock.calls[0][0].requestBody?.raw ?? '', 'base64url').toString('utf8');
    expect(mime).toContain('In-Reply-To: <parent@example.com>\r\n');
    expect(mime).toContain('References: <first@example.com> <second@example.com> <third@example.com> <parent@example.com>\r\n');
  });

  it('sends a verified reply whose parent has a malformed reference the reply leaves out', async () => {
    // 60 references plus the parent: the reply keeps the first and the last 49, so ref5 is not sent.
    const refs = Array.from({ length: 60 }, (_, i) => (i === 5 ? 'not-a-message-id' : `<ref${i}@example.com>`));
    get.mockResolvedValue({ data: { ...parent, payload: { headers: [...parentHeaders.slice(0, 2), { name: 'References', value: refs.join(' ') }] } } });
    const result = await sendEmail(verifiedReply);
    expect(result.isError).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    const mime = Buffer.from(send.mock.calls[0][0].requestBody?.raw ?? '', 'base64url').toString('utf8');
    const sent = /References: ([^\r\n]*)\r\n/.exec(mime)?.[1].split(' ') ?? [];
    expect(sent).toHaveLength(50);
    expect(sent[0]).toBe('<ref0@example.com>');
    expect(sent.at(-1)).toBe('<parent@example.com>');
    expect(sent).not.toContain('not-a-message-id');
  });

  it('refuses a verified reply whose kept references include a malformed one', async () => {
    const refs = ['<first@example.com>', 'not-a-message-id', '<third@example.com>'];
    get.mockResolvedValue({ data: { ...parent, payload: { headers: [...parentHeaders.slice(0, 2), { name: 'References', value: refs.join(' ') }] } } });
    const result = await sendEmail(verifiedReply);
    expect(get).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ status: 'not_executed', code: 'reply_target_unverified' });
  });

  it('uses the parent Message-ID as References when the parent has no References header', async () => {
    get.mockResolvedValue({ data: { ...parent, payload: { headers: parentHeaders.slice(0, 2) } } });
    const result = await sendEmail(verifiedReply);
    expect(result.isError).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    const mime = Buffer.from(send.mock.calls[0][0].requestBody?.raw ?? '', 'base64url').toString('utf8');
    expect(mime).toContain('References: <parent@example.com>\r\n');
  });

  it('still sends an ordinary reply with the existing degraded-threading warning', async () => {
    get.mockResolvedValue({ data: {} });
    const result = await sendEmail(reply);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].requestBody?.threadId).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      messageId: 'sent-1',
      warnings: [{ code: 'reply_threading_degraded' }],
    });
  });

  it('still sends a new email without looking up a parent', async () => {
    const result = await sendEmail({ ...reply, reply_to_message_id: undefined });
    expect(get).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(result.structuredContent).toEqual({ messageId: 'sent-1', threadId });
  });

  it('advertises attachment verification only on the registered send tool', async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const { items } = (tool.inputSchema.properties?.attachments ?? {}) as {
        items?: { properties?: Record<string, unknown>; required?: string[] };
      };
      if (tool.name === 'send_workspace_email') {
        expect(items?.properties?.expected_sha256).toMatchObject({ type: 'string', minLength: 64, maxLength: 64 });
        expect(items?.required).not.toContain('expected_sha256');
      } else {
        expect(items?.properties?.expected_sha256).toBeUndefined();
      }
    }
  });

  it('puts every verified attachment and the requested thread in the Gmail request', async () => {
    const first = Buffer.from([0, 255, 13, 10]);
    const second = Buffer.from('second file');
    const attachments = [localAttachment('one.bin', first), localAttachment('two.txt', second)];
    attachments[1].expected_sha256 = attachments[1].expected_sha256.toUpperCase();
    const result = await sendEmail({ ...verifiedReply, attachments }, authorize(...attachments));
    expect(result.structuredContent).toMatchObject({ messageId: 'sent-1', threadId });
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(request.requestBody?.threadId).toBe(threadId);
    const mime = Buffer.from(request.requestBody?.raw ?? '', 'base64url').toString('utf8');
    for (const [index, bytes] of [first, second].entries()) {
      const part = mime.split(`filename="${attachments[index].name}"\r\n\r\n`)[1]?.split('\r\n--')[0];
      expect(Buffer.from(part ?? '', 'base64')).toEqual(bytes);
    }
  });

  function expectAttachmentRefusal(result: Awaited<ReturnType<typeof sendEmail>>, reason: string, resolution = `${reason} Check that the attachment matches the intended file before sending again.`) {
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: reason, resolution, status: 'not_executed', code: 'attachment_unverified', message: reason },
      content: [{ text: expect.stringContaining(reason) }],
    });
    expect(send).not.toHaveBeenCalled();
  }

  it('refuses a different supplied filename even when the bytes match', async () => {
    const attachment = localAttachment('actual.txt', Buffer.from('approved'));
    const result = await sendEmail({ ...reply, attachments: [{ ...attachment, name: 'Actual.txt' }] });
    expectAttachmentRefusal(result, 'Email was not sent. The attachment filename does not match the file.');
  });

  it('refuses a same-size replacement during reply verification before any Gmail write', async () => {
    const first = localAttachment('first.txt', Buffer.from('first file'));
    const approved = localAttachment('file.txt', Buffer.from('approved'));
    const replacement = localAttachment('replacement.txt', Buffer.from('replaced'));
    get.mockImplementationOnce(async () => {
      renameSync(replacement.path, approved.path);
      return { data: parent };
    });
    const result = await sendEmail({ ...verifiedReply, attachments: [first, approved] }, authorize(first, approved));
    expect(get).toHaveBeenCalledOnce();
    expectAttachmentRefusal(result, 'Email was not sent. The attachment contents do not match the approved file.');
  });

  it.each([
    { expected_sha256: 'bad' },
    { expected_sha256: 'g'.repeat(64) },
    { expected_sha256: null },
    { path: undefined },
    { path: '' },
    { name: undefined },
    { content: '' },
    { content: 'eA==' },
  ])('refuses malformed verified attachments (%o) before looking up the parent', async fields => {
    const attachment = localAttachment('file.txt', Buffer.from('approved'));
    const result = await sendEmail({ ...verifiedReply, attachments: [{ ...attachment, ...fields }] });
    expectAttachmentRefusal(result, 'Email was not sent. Attachment verification requires a file path, a filename, and a valid SHA-256 digest, without inline content.',
      'Email was not sent. Attachment verification requires a file path, a filename, and a valid SHA-256 digest, without inline content.');
    expect(get).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('uses the authorized target name for symlink aliases and refuses a symlink at the authorized path', async () => {
    const bytes = Buffer.from('approved');
    const attachment = localAttachment('target.txt', bytes);
    const alias = join(dirname(attachment.path), 'alias.txt');
    symlinkSync(attachment.path, alias);
    const args = { ...verifiedReply, attachments: [{ ...attachment, path: alias }] };
    const unreadable = 'Email was not sent. The approved attachment could not be read.';
    expectAttachmentRefusal(await sendEmail(args), unreadable);
    expectAttachmentRefusal(await sendEmail(args, authorize()), unreadable);
    const central = authorize({ path: alias, canonicalPath: attachment.path });
    const wrongName = { ...args, attachments: [{ ...attachment, path: alias, name: 'alias.txt' }] };
    expectAttachmentRefusal(await sendEmail(wrongName, central),
      'Email was not sent. The attachment filename does not match the file.');
    expect((await sendEmail(args, central)).structuredContent).toMatchObject({ messageId: 'sent-1', threadId });
    expect(send).toHaveBeenCalledOnce();
    send.mockClear();
    const replacement = localAttachment('replacement.txt', bytes);
    unlinkSync(attachment.path);
    symlinkSync(replacement.path, attachment.path);
    expectAttachmentRefusal(await sendEmail(args, central), unreadable);
  });

  it('still accepts ordinary path aliases and inline content in the same send', async () => {
    const { path } = localAttachment('disk.txt', Buffer.from('on disk'));
    const result = await sendEmail({ ...reply, attachments: [
      { path, name: 'custom.txt' },
      { name: 'inline.txt', content: 'aW5saW5l' },
    ] });
    expect(result.structuredContent).toMatchObject({ messageId: 'sent-1', threadId });
    expect(send).toHaveBeenCalledOnce();
    const mime = Buffer.from(send.mock.calls[0][0].requestBody?.raw ?? '', 'base64url').toString('utf8');
    expect(mime).toContain('filename="custom.txt"\r\n\r\nb24gZGlzaw==');
    expect(mime).toContain('filename="inline.txt"\r\n\r\naW5saW5l');
  });
});
