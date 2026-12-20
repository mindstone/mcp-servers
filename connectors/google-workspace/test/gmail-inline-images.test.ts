import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { gmail_v1 } from 'googleapis';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AccountManager, initializeAccountModule } from '../src/modules/accounts/index.js';
import { FILE_READ_CAPABILITIES } from '../src/file-read-context.js';
import { buildMimeMessage } from '../src/modules/gmail/services/mime-builder.js';
import { GSuiteServer } from '../src/tools/server.js';

const { send, create, update, get } = vi.hoisted(() => ({
  send: vi.fn<(request: gmail_v1.Params$Resource$Users$Messages$Send) => Promise<{ data: gmail_v1.Schema$Message }>>(),
  create: vi.fn<(request: gmail_v1.Params$Resource$Users$Drafts$Create) => Promise<{ data: gmail_v1.Schema$Draft }>>(),
  update: vi.fn<(request: gmail_v1.Params$Resource$Users$Drafts$Update) => Promise<{ data: gmail_v1.Schema$Draft }>>(),
  get: vi.fn(),
}));

vi.mock('../src/modules/gmail/index.js', async () => {
  const { EmailService } = await import('../src/modules/gmail/services/email.js');
  const { SearchService } = await import('../src/modules/gmail/services/search.js');
  const { GmailAttachmentService } = await import('../src/modules/gmail/services/attachment.js');
  const { DraftService } = await import('../src/modules/gmail/services/draft.js');
  const api = { users: { messages: { send }, drafts: { create, update, get } } } as unknown as gmail_v1.Gmail;
  const attachments = GmailAttachmentService.getInstance();
  const email = new EmailService(new SearchService(), attachments, api);
  const draft = new DraftService(attachments);
  draft.updateClient(api);
  return {
    getGmailService: () => ({
      initialize: async () => {},
      sendEmail: email.sendEmail.bind(email),
      manageDraft: ({ action, email, data, draftId }: {
        action: 'create' | 'update';
        email: string;
        data: Parameters<typeof draft.createDraft>[1];
        draftId: string;
      }) => action === 'create' ? draft.createDraft(email, data) : draft.updateDraft(email, draftId, data),
    }),
  };
});

interface MimePart {
  headers: string;
  children: MimePart[];
  bytes: Buffer;
}

function parseMime(raw: string): MimePart {
  const separator = raw.indexOf('\r\n\r\n');
  expect(separator).toBeGreaterThan(0);
  const headers = raw.slice(0, separator);
  const body = raw.slice(separator + 4);
  const boundary = /^Content-Type: multipart\/[^\r\n]+boundary="([^"]+)"/im.exec(headers)?.[1];
  return {
    headers,
    children: boundary ? body.split(`--${boundary}`).slice(1, -1).map(part => parseMime(part.slice(2))) : [],
    bytes: boundary ? Buffer.alloc(0) : Buffer.from(body, 'base64'),
  };
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezsAAAAASUVORK5CYII=', 'base64');
const image = { name: 'chart \\"proof".txt', mimeType: 'text/plain', content_id: 'chart.v1', content: png.toString('base64') };
const standalone = { 'files/readMode': { version: 1, mode: 'standalone' } };
const fields = {
  to: ['reader@example.com'],
  subject: 'Quarterly report',
  is_html: true,
  body: '<p>before cid:prose</p><!-- <img src="cid:ignored"> --><IMG ALT="cid:alt" SRC=\'CID:chart.v1\'><p>after</p><img src="cid:chart.v1">',
};

let client: Client;
let server: Server;
let workspace: string | undefined;

beforeAll(async () => {
  const initialize = vi.spyOn(AccountManager.prototype, 'initialize').mockResolvedValue(undefined);
  await initializeAccountModule();
  initialize.mockRestore();
});

beforeEach(async () => {
  vi.spyOn(AccountManager.prototype, 'authMode', 'get').mockReturnValue('bridge');
  vi.spyOn(AccountManager.prototype, 'getCurrentAccountEmail').mockResolvedValue('writer@example.com');
  vi.spyOn(AccountManager.prototype, 'withTokenRenewal').mockImplementation(async (_email, operation) => operation());
  const message = { id: 'm1', threadId: 't1' };
  const draft = { id: 'd1', message };
  send.mockReset().mockResolvedValue({ data: message });
  for (const request of [create, update, get]) request.mockReset().mockResolvedValue({ data: draft });
  server = (new GSuiteServer() as unknown as { server: Server }).server;
  client = new Client({ name: 'gmail-inline-test', version: '1.0.0' }, { capabilities: FILE_READ_CAPABILITIES });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
  vi.restoreAllMocks();
});

function assertRelated(part: MimePart, originalBody = fields.body): string {
  expect(part.headers).toMatch(/^Content-Type: multipart\/related; type="text\/html"; boundary=/im);
  expect(part.children).toHaveLength(2);
  const [html, inline] = part.children;
  expect(html.headers).toContain('Content-Type: text/html');
  expect(inline.headers).toContain('Content-Type: image/png');
  expect(inline.headers).toContain('Content-Disposition: inline;');
  const cid = /^Content-ID: <(chart\.v1\.[a-f\d-]+@inline\.invalid)>$/im.exec(inline.headers)?.[1];
  expect(cid).toBeDefined();
  expect(html.bytes.toString()).toBe(originalBody.replace(/cid:chart\.v1/gi, `cid:${cid}`));
  expect(inline.bytes).toEqual(png);
  return cid!;
}

it('sends HTML and its images together, with ordinary attachments outside the related part', async () => {
  const attachments = [{ name: 'notes.txt', content: 'bm90ZXM=', mimeType: 'text/plain' }, image];
  const result = await client.callTool({ name: 'send_workspace_email', arguments: { ...fields, attachments }, _meta: standalone });
  expect(result).not.toHaveProperty('isError', true);
  const raw = send.mock.calls[0][0].requestBody!.raw!;
  const mime = parseMime(Buffer.from(raw, 'base64url').toString());
  expect(mime.headers).toContain('Content-Type: multipart/mixed;');
  expect(mime.children).toHaveLength(2);
  const [related, ordinary] = mime.children;
  assertRelated(related);
  expect(related.children[1].headers).toContain(String.raw`filename="chart \\\"proof\".txt"`);
  expect(ordinary.headers).toContain('Content-Disposition: attachment; filename="notes.txt"');
  expect(ordinary.headers).not.toContain('Content-ID');
  expect(ordinary.bytes.toString()).toBe('notes');
});

it('creates and updates dedicated drafts with related MIME and fresh wire IDs', async () => {
  const data = { ...fields, attachments: [image] };
  const saved = await client.callTool({ name: 'create_workspace_draft', arguments: data, _meta: standalone });
  const changed = await client.callTool({ name: 'update_workspace_draft', arguments: { ...data, draft_id: 'd1' }, _meta: standalone });
  expect(saved).not.toHaveProperty('isError', true);
  expect(changed).not.toHaveProperty('isError', true);
  const rawOf = (request: { requestBody?: gmail_v1.Schema$Draft }) => Buffer.from(request.requestBody!.message!.raw!, 'base64url').toString();
  const first = assertRelated(parseMime(rawOf(create.mock.calls[0][0])));
  const second = assertRelated(parseMime(rawOf(update.mock.calls[0][0])));
  expect(first).not.toBe(second);
  expect(update.mock.calls[0][0]).toMatchObject({ id: 'd1', requestBody: { message: { threadId: 't1' } } });
});

it.each(['create', 'update'] as const)('uses the discovered manage-draft shape and its nested file selector to %s', async action => {
  const definition = (await client.listTools()).tools.find(tool => tool.name === 'manage_workspace_draft')!;
  expect(definition.inputSchema.properties).not.toHaveProperty('attachments');
  expect(definition.inputSchema.properties?.data).toMatchObject({ properties: {
    is_html: { type: 'boolean' },
    attachments: { items: { properties: { content_id: { type: 'string' } } } },
  } });
  expect(definition.inputSchema.properties?.action).toMatchObject({ enum: ['create', 'read', 'update', 'delete', 'send'] });
  expect(definition.description).toContain('resupply any inline images');
  const readInputs = definition._meta?.['files/readInputs'] as { inputs: Array<{ selector: string[] }> };
  const location = readInputs.inputs[0].selector.map(segment => segment === '*' ? 0 : segment);
  expect(location).toEqual(['data', 'attachments', 0, 'path']);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'gmail-draft-image-')));
  const path = join(workspace, 'chart.txt');
  writeFileSync(path, png);
  const result = await client.callTool({
    name: definition.name,
    arguments: { action, draft_id: 'd1', data: { ...fields, attachments: [{ path, content_id: image.content_id }] } },
    _meta: { 'files/readMode': { version: 1, mode: 'central', reads: [{ location, rawPath: path, canonicalPath: path }] } },
  });
  expect(result).not.toHaveProperty('isError', true);
  const request = action === 'create' ? create.mock.calls[0][0] : update.mock.calls[0][0];
  assertRelated(parseMime(Buffer.from(request.requestBody!.message!.raw!, 'base64url').toString()));
});

it.each([
  [{ is_html: false }, 'Set is_html to true'],
  [{ body: '<div title=\'<img src="cid:chart.v1">\'>text</div><!-- <img src="cid:chart.v1"> -->' }, 'remove content_id'],
  [{ attachments: [image, image] }, 'different content_id'],
  [{ attachments: [{ ...image, content_id: 'chart\r\nX-Forged' }] }, 'Use 1–64'],
  [{ attachments: [{ ...image, mimeType: 'image/png', content: 'bm90IGFuIGltYWdl' }] }, 'Use a PNG'],
  [{ attachments: [{ ...image, content: image.content + '!' }] }, 'Supply valid base64'],
])('rejects invalid inline-image arguments before writing a draft (%s)', async (override, message) => {
  const result = await client.callTool({
    name: 'update_workspace_draft',
    arguments: { ...fields, attachments: [image], draft_id: 'd1', ...override },
    _meta: standalone,
  });
  expect(result).toHaveProperty('isError', true);
  expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(message) })]));
  expect(update).not.toHaveBeenCalled();
});

it('sends and saves a quoted picture whose file did not come along, with the HTML unchanged', async () => {
  const body = '<p>Thanks</p><blockquote><img src="cid:image001.png@example.com"><img src=cid:logo></blockquote>';
  for (const [name, args] of [
    ['send_workspace_email', {}], ['create_workspace_draft', {}], ['update_workspace_draft', { draft_id: 'd1' }],
  ] as const) {
    const result = await client.callTool({ name, arguments: { ...fields, body, ...args }, _meta: standalone });
    expect(result, name).not.toHaveProperty('isError', true);
  }
  const raws = [
    send.mock.calls[0][0].requestBody!.raw!,
    create.mock.calls[0][0].requestBody!.message!.raw!,
    update.mock.calls[0][0].requestBody!.message!.raw!,
  ];
  for (const raw of raws) {
    expect(parseMime(Buffer.from(raw, 'base64url').toString()).children.map(part => part.bytes.toString())).toEqual([body]);
  }
});

it('places a new picture and leaves the quoted one beside it alone', async () => {
  const body = '<img src="cid:chart.v1"><blockquote><img src="cid:image001.png@example.com"></blockquote>';
  const result = await client.callTool({
    name: 'send_workspace_email', arguments: { ...fields, body, attachments: [image] }, _meta: standalone,
  });
  expect(result).not.toHaveProperty('isError', true);
  assertRelated(parseMime(Buffer.from(send.mock.calls[0][0].requestBody!.raw!, 'base64url').toString()), body);
});

it('keeps the existing plain MIME bytes, including ordinary attachment headers and wrapping', () => {
  const content = Buffer.alloc(60, 0x61).toString('base64');
  const raw = Buffer.from(buildMimeMessage({
    to: fields.to,
    subject: fields.subject,
    body: 'Plain café',
    attachments: [{ filename: 'notes\\".txt', mimeType: 'text/plain', content }],
  }), 'base64url').toString();
  const boundary = /boundary="(boundary_[\da-f-]+)"/.exec(raw)?.[1];
  expect(boundary).toBeDefined();
  expect(raw).toBe([
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    'To: reader@example.com',
    'Subject: Quarterly report',
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    'UGxhaW4gY2Fmw6k=',
    `--${boundary}`,
    'Content-Type: text/plain',
    'Content-Transfer-Encoding: base64',
    String.raw`Content-Disposition: attachment; filename="notes\\".txt"`,
    '',
    content.slice(0, 76),
    content.slice(76),
    `--${boundary}--`,
  ].join('\r\n'));
});

it('leaves a plain-text body that quotes an image tag unchanged', () => {
  const body = 'Use <img src="cid:logo"> in the template.';
  const raw = buildMimeMessage({ to: fields.to, subject: fields.subject, body });
  const mime = parseMime(Buffer.from(raw, 'base64url').toString());
  expect(mime.children[0].headers).toContain('Content-Type: text/plain');
  expect(mime.children[0].bytes.toString()).toBe(body);
});

it('preserves HTML body bytes with an HTTPS image and cid: in prose', () => {
  const body = '<p>Café and cid:prose</p><img src="https://example.com/chart.png">';
  const raw = buildMimeMessage({ to: fields.to, subject: fields.subject, body, isHtml: true });
  const mime = parseMime(Buffer.from(raw, 'base64url').toString());
  expect(mime.headers).toContain('Content-Type: multipart/mixed;');
  expect(mime.children).toHaveLength(1);
  expect(mime.children[0].headers).toContain('Content-Type: text/html');
  expect(mime.children[0].bytes).toEqual(Buffer.from(body));
});
