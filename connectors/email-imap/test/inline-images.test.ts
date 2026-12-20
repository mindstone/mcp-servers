import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMailboxes, createMessages } from './fixtures/email-data.js';
import { createImapMock } from './helpers/imap-mock.js';
import { createTestClient, type McpTestClient } from './helpers/mcp-test-client.js';

const { MockImapFlow } = createImapMock({ mailboxes: createMailboxes(), messages: createMessages() });
vi.mock('imapflow', () => ({ ImapFlow: MockImapFlow }));
const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock('../src/smtp-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/smtp-client.js')>(),
  getTransport: async () => ({ sendMail }),
}));

interface MimePart {
  headers: string;
  children: MimePart[];
  bytes: Buffer;
}

function parseMime(raw: string): MimePart {
  const separator = raw.indexOf('\r\n\r\n');
  expect(separator).toBeGreaterThan(0);
  const headers = raw.slice(0, separator).replace(/\r\n[ \t]+/g, ' ');
  const body = raw.slice(separator + 4).replace(/\r\n$/, '');
  const boundary = /^Content-Type: multipart\/[^\r\n]+boundary="([^"]+)"/im.exec(headers)?.[1];
  let bytes = Buffer.alloc(0);
  if (!boundary) {
    if (/^Content-Transfer-Encoding: base64$/im.test(headers)) bytes = Buffer.from(body, 'base64');
    else if (/^Content-Transfer-Encoding: quoted-printable$/im.test(headers)) {
      bytes = Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
    } else bytes = Buffer.from(body);
  }
  return {
    headers,
    children: boundary ? body.split(`--${boundary}`).slice(1, -1).map(part => parseMime(part.slice(2))) : [],
    bytes,
  };
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezsAAAAASUVORK5CYII=', 'base64');
const fields = {
  to: 'reader@example.com',
  subject: 'Quarterly report',
  text: 'Plain version',
  html: '<p>before cid:prose</p><!-- <img src="cid:ignored"> --><IMG ALT="cid:alt" SRC=\'CID:chart\'><p>after</p><img src="cid:chart">',
};

let client: McpTestClient;
let workspace: string;
let attachments: Array<{ path: string; content_id?: string }>;
let sent: Buffer[];
let append: ReturnType<typeof vi.spyOn<typeof MockImapFlow.prototype, 'append'>>;
let deleteDraft: ReturnType<typeof vi.spyOn<typeof MockImapFlow.prototype, 'messageDelete'>>;

beforeEach(async () => {
  workspace = mkdtempSync(join(tmpdir(), 'imap-inline-test-'));
  const picture = join(workspace, 'picture.txt');
  const note = join(workspace, 'note.txt');
  writeFileSync(picture, png);
  writeFileSync(note, 'attachment bytes');
  attachments = [{ path: note }, { path: picture, content_id: 'chart' }];
  append = vi.spyOn(MockImapFlow.prototype, 'append');
  deleteDraft = vi.spyOn(MockImapFlow.prototype, 'messageDelete');
  sent = [];
  sendMail.mockReset().mockImplementation(async options => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const result = await transport.sendMail(options);
    sent.push(result.message);
    transport.close();
    return result;
  });
  client = await createTestClient({ env: { MCP_HOST_BRIDGE_STATE: '', MCP_WORKSPACE_PATH: workspace } });
  const result = await client.callTool('configure_email_imap', {
    email: 'writer@example.com', password: 'test-password', provider: 'icloud',
  });
  expect(result.isError).toBeFalsy();
});

afterEach(async () => {
  await client.close();
  rmSync(workspace, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function assertMime(raw: Buffer): string {
  const mime = parseMime(raw.toString());
  expect(mime.headers).toContain('Content-Type: multipart/mixed;');
  expect(mime.children).toHaveLength(2);
  const [alternative, ordinary] = mime.children;
  expect(alternative.headers).toContain('Content-Type: multipart/alternative;');
  expect(alternative.children).toHaveLength(2);
  const [plain, related] = alternative.children;
  expect(plain.headers).toContain('Content-Type: text/plain');
  expect(plain.bytes.toString().trimEnd()).toBe(fields.text);
  expect(related.headers).toMatch(/^Content-Type: multipart\/related; type="text\/html";/im);
  expect(related.children).toHaveLength(2);
  const [html, inline] = related.children;
  expect(html.headers).toContain('Content-Type: text/html');
  expect(inline.headers).toContain('Content-Type: image/png');
  expect(inline.headers).toContain('Content-Disposition: inline;');
  const cid = /^Content-ID: <(chart\.[a-f\d-]+@inline\.invalid)>$/im.exec(inline.headers)?.[1];
  expect(cid).toBeDefined();
  expect(html.bytes.toString().trimEnd()).toBe(fields.html.replace(/cid:chart/gi, `cid:${cid}`));
  expect(inline.bytes).toEqual(png);
  expect(ordinary.headers).toContain('Content-Disposition: attachment; filename=note.txt');
  expect(ordinary.headers).not.toContain('Content-ID');
  expect(ordinary.bytes.toString()).toBe('attachment bytes');
  return cid!;
}

it('composes the SMTP message with the plain alternative and a related HTML body', async () => {
  const result = await client.callTool('email_send', { ...fields, attachments });
  expect(result.isError).toBeFalsy();
  expect(sent).toHaveLength(1);
  assertMime(sent[0]);
});

it('appends real MIME on save and update, then removes the replaced draft', async () => {
  const data = { ...fields, attachments };
  const saved = await client.callTool('email_save_draft', data);
  const updated = await client.callTool('email_update_draft', { ...data, uid: 42 });
  expect(saved.isError).toBeFalsy();
  expect(updated.isError).toBeFalsy();
  expect(append).toHaveBeenCalledTimes(2);
  const first = assertMime(append.mock.calls[0][1]);
  const second = assertMime(append.mock.calls[1][1]);
  expect(first).not.toBe(second);
  expect(append.mock.calls[1][2]).toEqual(['\\Draft', '\\Seen']);
  expect(deleteDraft).toHaveBeenCalledWith([42], { uid: true });
  expect(append.mock.invocationCallOrder[1]).toBeLessThan(deleteDraft.mock.invocationCallOrder[0]);
});

it.each([
  ['missing HTML', 'Put the inline image reference in the html field.'],
  ['unreferenced image', 'remove content_id'],
  ['duplicate ID', 'different content_id'],
  ['invalid ID', 'Use 1–64'],
  ['non-image file', 'Use a PNG'],
])('rejects %s before attempting SMTP or replacing a draft', async (failure, message) => {
  const args = { ...fields, attachments: [...attachments] };
  switch (failure) {
    case 'missing HTML': args.html = ''; break;
    case 'unreferenced image': args.html = '<p>cid:chart</p><!-- <img src="cid:chart"> -->'; break;
    case 'duplicate ID': args.attachments.push(attachments[1]); break;
    case 'invalid ID': args.attachments[1] = { ...attachments[1], content_id: 'chart\r\nX-Forged' }; break;
    case 'non-image file': args.attachments[1] = { path: attachments[0].path, content_id: 'chart' }; break;
  }
  for (const [tool, input] of [['email_send', args], ['email_update_draft', { ...args, uid: 42 }]] as const) {
    const result = await client.callTool(tool, input);
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({ error: expect.stringContaining(message) });
  }
  expect(sendMail).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
  expect(deleteDraft).not.toHaveBeenCalled();
});

it('keeps plain text and ordinary attachments in the same MIME tree without inline images', async () => {
  const result = await client.callTool('email_send', { to: fields.to, subject: fields.subject, text: 'plain cid:prose', attachments: [attachments[0]] });
  expect(result.isError).toBeFalsy();
  const mime = parseMime(sent[0].toString());
  expect(mime.headers).toContain('Content-Type: multipart/mixed;');
  expect(mime.children).toHaveLength(2);
  expect(mime.children[0].headers).toContain('Content-Type: text/plain');
  expect(mime.children[0].bytes.toString().trimEnd()).toBe('plain cid:prose');
  expect(mime.children[1].headers).toContain('Content-Disposition: attachment; filename=note.txt');
  expect(mime.children[1].bytes.toString()).toBe('attachment bytes');
});

it('leaves a plain-text body that quotes an image tag unchanged', async () => {
  const text = 'Use <img src="cid:logo"> in the template.';
  const result = await client.callTool('email_send', { to: fields.to, subject: fields.subject, text });
  expect(result.isError, result.text).toBeFalsy();
  const mime = parseMime(sent[0].toString());
  expect(mime.headers).toContain('Content-Type: text/plain');
  expect(mime.bytes.toString().trimEnd()).toBe(text);
});

it('preserves HTML body bytes with an HTTPS image and cid: in prose', async () => {
  const html = '<p>Café and cid:prose</p><img src="https://example.com/chart.png">';
  const result = await client.callTool('email_send', { to: fields.to, subject: fields.subject, html });
  expect(result.isError).toBeFalsy();
  expect(sent).toHaveLength(1);
  const mime = parseMime(sent[0].toString());
  expect(mime.headers).toContain('Content-Type: text/html');
  expect(mime.bytes).toEqual(Buffer.from(html));
});

it('sends and saves a quoted picture whose file did not come along, with the HTML unchanged', async () => {
  const html = '<p>Thanks</p><blockquote><img src="cid:image001.png@example.com"><img src=cid:logo></blockquote>';
  const draft = { to: fields.to, subject: fields.subject, html };
  for (const [tool, input] of [
    ['email_send', draft], ['email_save_draft', draft], ['email_update_draft', { ...draft, uid: 42 }],
  ] as const) {
    const result = await client.callTool(tool, input);
    expect(result.isError, result.text).toBeFalsy();
  }
  const messages = [sent[0], ...append.mock.calls.map(([, message]) => message)];
  expect(messages).toHaveLength(3);
  for (const message of messages) expect(parseMime(message.toString()).bytes.toString().trimEnd()).toBe(html);
});

it('places a new picture and leaves the quoted one beside it alone', async () => {
  const quoted = '<img src="cid:image001.png@example.com">';
  const result = await client.callTool('email_send', {
    ...fields, html: `<img src="cid:chart">${quoted}`, attachments: [attachments[1]],
  });
  expect(result.isError, result.text).toBeFalsy();
  const message = sent[0].toString();
  const cid = /^Content-ID: <(chart\.[a-f\d-]+@inline\.invalid)>/im.exec(message)?.[1];
  expect(cid).toBeDefined();
  const bodies = (part: ReturnType<typeof parseMime>): string[] =>
    part.children.length ? part.children.flatMap(bodies) : [part.bytes.toString().trimEnd()];
  expect(bodies(parseMime(message))).toContain(`<img src="cid:${cid}">${quoted}`);
});
