import fs, { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { createInMemoryTestClient, type McpTestClient } from '@mindstone/mcp-test-harness';
import { createMicrosoftConfigDir, type MicrosoftTestConfig } from './fixtures/mcp-test-client.js';
import { mswServer } from './fixtures/setup.js';

const graph = 'https://graph.microsoft.com';
const draft = '/v1.0/me/messages/draft-1';
const collection = draft + '/attachments';
const select = 'id,name,contentType,isInline,size';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64');
const ordinary = Buffer.from('ordinary attachment\n');
const capabilities = { experimental: { 'files/readModes': { version: 1 } } };
const fileType = '#microsoft.graph.fileAttachment';
const existing = [
  { id: 'keep', '@odata.type': fileType, isInline: true },
  { id: 'ordinary', '@odata.type': fileType, isInline: false },
  { id: 'not-file', '@odata.type': '#microsoft.graph.itemAttachment', isInline: true },
];

let cfg: MicrosoftTestConfig;
let client: McpTestClient | undefined;
let base: string;
let workspace: string;
let imagePath: string;
let ordinaryPath: string;
let requests: { method: string; url: URL; body?: Record<string, unknown> }[];
let respond: (request: typeof requests[number]) => HttpResponse | undefined;

beforeEach(() => {
  cfg = createMicrosoftConfigDir();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mail-outbound-')));
  workspace = join(base, 'workspace');
  mkdirSync(workspace);
  imagePath = join(workspace, 'picture.bin');
  ordinaryPath = join(workspace, 'notes.txt');
  writeFileSync(imagePath, png);
  writeFileSync(ordinaryPath, ordinary);
  requests = [];
  respond = () => undefined;
  mswServer.use(http.all(/^https:\/\/graph\.microsoft\.com\/v1\.0\//, async ({ request }) => {
    const method = request.method;
    const url = new URL(request.url);
    const body = ['POST', 'PATCH'].includes(method) ? await request.json() as Record<string, unknown> : undefined;
    const captured = { method, url, body };
    requests.push(captured);
    if (method === 'GET' && url.searchParams.get('$select')?.split(',').includes('contentId')) {
      return fail(400);
    }
    const response = respond(captured);
    if (response) return response;
    if (method === 'GET' && url.pathname === draft) return HttpResponse.json({ id: 'draft-1', isDraft: true });
    if (method === 'GET') return HttpResponse.json({ value: [] });
    if (method === 'DELETE') return new HttpResponse(null, { status: 204 });
    if (url.pathname === '/v1.0/me/sendMail' || url.pathname.endsWith('/send')) {
      return new HttpResponse(null, { status: 202 });
    }
    return HttpResponse.json({ id: 'draft-1' }, { status: method === 'POST' ? 201 : 200 });
  }));
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  cfg.cleanup();
  rmSync(base, { recursive: true, force: true });
});

async function connect(negotiate = false) {
  vi.resetModules();
  vi.stubEnv('MS_CLIENT_ID', 'mock-client-id');
  vi.stubEnv('MS_CONFIG_DIR', cfg.configPath);
  vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
  const { createServer } = await import('../src/server.js');
  return client = await createInMemoryTestClient({
    createServer,
    clientCapabilities: negotiate ? capabilities : undefined,
  });
}

function sends() {
  return { to: ['jane@example.com'], subject: 'Report', body: 'Results' };
}

// Adding files starts by checking that the message is still a draft.
const draftCheck = `GET ${draft}`;

function sequence() {
  return requests.map(({ method, url }) => `${method} ${url.pathname}`);
}

function fail(status: number) {
  return HttpResponse.json({ error: { code: 'TestError', message: 'Graph rejected the request.' } }, { status });
}

const html = "<p>before</p><IMG ALT='x > y' SRC='CID:chart'><p>after</p><img src=\"cid:chart\">";
const fakeReferences = '<!-- <img src="cid:no"> --><p title=\'<img src="cid:no">\'>cid:prose</p><script>const text = "<img src=cid:no>";</script>';

function assertInline(image: Record<string, string>, body: { contentType: string; content: string }) {
  expect(image).toMatchObject({
    '@odata.type': fileType, name: 'plot.wrong', contentType: 'image/png', isInline: true,
  });
  expect(Buffer.from(image.contentBytes, 'base64')).toEqual(png);
  expect(image.contentId).toMatch(/^chart\.[a-f\d-]+@inline\.invalid$/);
  expect(body).toEqual({ contentType: 'HTML', content: html.replace(/cid:chart/gi, `cid:${image.contentId}`) + fakeReferences });
}

function assertOrdinary(file: Record<string, string>) {
  expect(file).toEqual({
    '@odata.type': fileType, name: 'notes.txt',
    contentBytes: ordinary.toString('base64'),
  });
}

function inline() {
  return { path: imagePath, content_id: 'chart', filename: '../hidden\\plot.wrong' };
}

it.each(['send_email', 'create_draft'])('serializes inline and ordinary files through %s', async tool => {
  const mcp = await connect();
  const ids = [];
  for (let call = 0; call < 2; call++) {
    const result = await mcp.callTool(tool, {
      ...sends(), body: html + fakeReferences, attachments: [inline(), { path: ordinaryPath }],
    });
    expect(result.isError, result.text).toBeFalsy();
    const [request] = requests.slice(call);
    expect(request.url.pathname).toBe(tool === 'send_email' ? '/v1.0/me/sendMail' : '/v1.0/me/messages');
    const message = (tool === 'send_email' ? request.body!.message : request.body) as {
      body: { contentType: string; content: string }; attachments: Record<string, string>[];
    };
    expect(message.attachments).toHaveLength(2);
    assertInline(message.attachments[0], message.body);
    assertOrdinary(message.attachments[1]);
    ids.push(message.attachments[0].contentId);
  }
  expect(ids[0]).not.toBe(ids[1]);
});

it.each(['send_email', 'create_draft'])('keeps the no-file Graph payload for %s', async tool => {
  const mcp = await connect(true);
  expect((await mcp.callTool(tool, sends())).isError).toBeFalsy();
  const message = {
    subject: 'Report', body: { contentType: 'Text', content: 'Results' },
    toRecipients: [{ emailAddress: { address: 'jane@example.com' } }],
  };
  expect(requests[0].body).toEqual(tool === 'send_email'
    ? { message: { ...message, importance: 'normal' } }
    : message);
});

it.each(['send_email', 'create_draft', 'update_draft'])('uses exact authorized canonical bytes through %s', async tool => {
  const mcp = await connect(true);
  expect(mcp.client.getServerCapabilities()?.experimental).toEqual(capabilities.experimental);
  const listed = (await mcp.client.listTools()).tools.find(t => t.name === tool);
  expect(listed?._meta?.['files/readInputs']).toEqual({
    version: 1, inputs: [{ selector: ['attachments', '*', 'path'], base: 'connectorCwd', expandTilde: true }],
  });
  expect(listed?.annotations?.destructiveHint).toBe(true);
  expect(listed?.annotations?.idempotentHint).toBeUndefined();
  expect(listed?.description).toContain('<img src="cid:chart"');
  const canonicalPath = join(base, 'approved.txt');
  writeFileSync(canonicalPath, ordinary);
  const extra = { version: 1, mode: 'central', reads: [{ rawPath: 'notes.txt', canonicalPath, location: ['attachments', 0, 'path'] }] };
  const args = tool === 'update_draft' ? { id: 'draft-1' } : sends();
  const inputs = { ...args, attachments: [{ path: 'notes.txt' }] };
  const missing = await mcp.client.callTool({ name: tool, arguments: { ...inputs, _meta: { 'files/readMode': extra } } });
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).toContain('valid request files/readMode metadata');
  const malformed = await mcp.client.callTool({ name: tool, arguments: inputs, _meta: { 'files/readMode': { ...extra, version: 2 } } });
  expect(malformed.isError).toBe(true);
  const mismatched = await mcp.client.callTool({
    name: tool, arguments: inputs,
    _meta: { 'files/readMode': { ...extra, reads: [{ ...extra.reads[0], location: ['attachments', 1, 'path'] }] } },
  });
  expect(mismatched.isError).toBe(true);
  expect(JSON.stringify(mismatched.content)).toContain('allowed concrete operand');
  expect(requests).toHaveLength(0);

  const result = await mcp.client.callTool({ name: tool, arguments: inputs, _meta: { 'files/readMode': extra } });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(requests).toHaveLength(tool === 'update_draft' ? 2 : 1);
  const { body } = requests.at(-1)!;
  const message = (tool === 'send_email' ? body!.message : body) as { attachments: Record<string, string>[] };
  assertOrdinary(tool === 'update_draft' ? body as Record<string, string> : message.attachments[0]);
});

it('blocks outside paths in both standalone modes', async () => {
  const outside = join(base, 'outside.txt');
  writeFileSync(outside, ordinary);
  const args = { ...sends(), attachments: [{ path: outside }] };
  let mcp = await connect();
  const standalone = await mcp.callTool('send_email', args);
  expect(standalone.isError).toBe(true);
  expect(standalone.text).toContain('outside the workspace');
  await mcp.close();
  mcp = await connect(true);
  const explicit = await mcp.client.callTool({
    name: 'send_email', arguments: args, _meta: { 'files/readMode': { version: 1, mode: 'standalone' } },
  });
  expect(explicit.isError).toBe(true);
  expect(JSON.stringify(explicit.content)).toContain('outside the workspace');
  expect(requests).toHaveLength(0);
});

it.skipIf(process.platform === 'win32')('rejects a canonical attachment path retargeted to a symlink after approval', async () => {
  const mcp = await connect(true);
  const other = join(base, 'outside.txt');
  writeFileSync(other, ordinary);
  unlinkSync(imagePath);
  symlinkSync(other, imagePath);
  const result = await mcp.client.callTool({
    name: 'send_email', arguments: { ...sends(), attachments: [{ path: imagePath }] },
    _meta: { 'files/readMode': { version: 1, mode: 'central', reads: [
      { rawPath: imagePath, canonicalPath: imagePath, location: ['attachments', 0, 'path'] },
    ] } },
  });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('changed during validation');
  expect(requests).toHaveLength(0);
});

it('names the attachment, not its full path, when an approved file has moved', async () => {
  const mcp = await connect(true);
  const result = await mcp.client.callTool({
    name: 'send_email', arguments: { ...sends(), attachments: [{ path: 'report.txt' }] },
    _meta: { 'files/readMode': { version: 1, mode: 'central', reads: [
      { rawPath: 'report.txt', canonicalPath: join(workspace, 'report.txt'), location: ['attachments', 0, 'path'] },
    ] } },
  });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('Attachment 1 could not be opened');
  expect(JSON.stringify(result.content)).not.toContain(workspace);
  expect(requests).toHaveLength(0);
});

it('leaves the folder path out when the workspace is missing', async () => {
  const mcp = await connect();
  rmSync(workspace, { recursive: true });
  const result = await mcp.callTool('send_email', { ...sends(), attachments: [{ path: imagePath }] });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('The workspace folder could not be opened');
  expect(result.text).not.toContain(workspace);
  expect(requests).toHaveLength(0);
});

it.each([
  ['is swapped for another', 'statSync', 'Attachment 1 changed during validation'],
  ['grows', 'fstatSync', 'Attachment 1 changed size while being read'],
] as const)('sends nothing when a file %s while it is being read', async (change, step, message) => {
  const mcp = await connect();
  const real = fs[step] as (...args: unknown[]) => fs.Stats;
  const open = fs.openSync;
  let fd: number | undefined;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
    const opened = open(...args);
    if (args[0] === imagePath) fd = opened;
    return opened;
  });
  const stepSpy = vi.spyOn(fs, step).mockImplementation(((...args: unknown[]) => {
    const stat = real(...args);
    if (fd === undefined || (args[0] !== imagePath && args[0] !== fd)) return stat;
    if (change === 'grows') fs.appendFileSync(imagePath, 'more');
    else stat.ino += 1;
    return stat;
  }) as never);
  syncBuiltinESMExports();
  try {
    const result = await mcp.callTool('send_email', { ...sends(), attachments: [{ path: imagePath }] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
    expect(requests).toHaveLength(0);
  } finally {
    stepSpy.mockRestore();
    openSpy.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each(['realpathSync', 'statSync'] as const)('leaves the path out when a file vanishes before %s checks it again', async step => {
  const mcp = await connect(true);
  const real = fs[step] as (...args: unknown[]) => unknown;
  let opened = false;
  const open = fs.openSync;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
    opened ||= args[0] === imagePath;
    return open(...args);
  });
  const stepSpy = vi.spyOn(fs, step).mockImplementation(((...args: unknown[]) => {
    if (opened && args[0] === imagePath) throw new Error(`ENOENT: no such file or directory, '${imagePath}'`);
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  try {
    const result = await mcp.client.callTool({
      name: 'send_email', arguments: { ...sends(), attachments: [{ path: imagePath }] },
      _meta: { 'files/readMode': { version: 1, mode: 'central', reads: [
        { rawPath: imagePath, canonicalPath: imagePath, location: ['attachments', 0, 'path'] },
      ] } },
    });
    expect(opened).toBe(true);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Attachment 1 changed during validation');
    expect(JSON.stringify(result.content)).not.toContain(workspace);
    expect(requests).toHaveLength(0);
  } finally {
    stepSpy.mockRestore();
    openSpy.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each([
  ['plain text', ['chart'], /Provide an HTML body/],
  ['<img src="cid:chart">', ['chart', 'chart'], /Each must be unique/],
  ['<img src="cid:chart">', ['chart\n'], /1–64 letters/],
  ['<p>cid:chart</p>', ['chart'], /or remove that attachment/],
  [fakeReferences, ['chart'], /or remove that attachment/],
  ['<img src=cid:chart>', ['chart'], /Use a PNG/],
] as const)('rejects invalid image inputs before sending (%s, %j)', async (body, ids, error) => {
  const mcp = await connect();
  const result = await mcp.callTool('send_email', {
    ...sends(), body, attachments: ids.map(content_id => ({ path: ordinaryPath, content_id })),
  });
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(error);
  expect(requests).toHaveLength(0);
});

it.each(['send_email', 'create_draft', 'update_draft'])('%s leaves a quoted picture whose file did not come along as written', async tool => {
  const mcp = await connect();
  const quoted = '<blockquote><img src="cid:image001.png@example.com"><img src=cid:logo></blockquote>';
  const args = tool === 'update_draft' ? { id: 'draft-1' } : sends();
  const result = await mcp.callTool(tool, {
    ...args, body: `<img src="cid:chart">${quoted}`, attachments: [{ path: imagePath, content_id: 'chart' }],
  });
  expect(result.isError, result.text).toBeFalsy();
  const plain = await mcp.callTool(tool, { ...args, body: quoted });
  expect(plain.isError, plain.text).toBeFalsy();
  const bodies = requests.flatMap(({ body }) => {
    const message = (body?.message ?? body) as { body?: { content: string } } | undefined;
    return message?.body ? [message.body.content] : [];
  });
  expect(bodies).toEqual([
    expect.stringMatching(/^<img src="cid:chart\.[a-f\d-]+@inline\.invalid"><blockquote>/), quoted,
  ]);
  expect(bodies[0].endsWith(quoted)).toBe(true);
});

it.each(['.chart', 'chart.', 'a..b'])('sends a valid message ID for content_id %s', async content_id => {
  const mcp = await connect();
  const result = await mcp.callTool('send_email', {
    ...sends(), body: `<img src="cid:${content_id}">`, attachments: [{ path: imagePath, content_id }],
  });
  expect(result.isError, result.text).toBeFalsy();
  const sent = JSON.stringify(requests[0].body);
  const contentId = /"contentId":"([^"]+)"/.exec(sent)![1];
  expect(contentId).toMatch(/^[\w-]+(\.[\w-]+)*@inline\.invalid$/);
  expect(sent).toContain(`cid:${contentId}`);
});

it('enforces the exact per-file boundary and aggregate request size', async () => {
  const mcp = await connect();
  truncateSync(ordinaryPath, 3_000_000);
  const args = { ...sends(), attachments: [{ path: ordinaryPath }] };
  const tooLarge = await mcp.callTool('send_email', args);
  expect(tooLarge.isError).toBe(true);
  expect(tooLarge.text).toContain('under 3 MB');
  expect(requests).toHaveLength(0);

  truncateSync(ordinaryPath, 2_999_999);
  const underLimit = await mcp.callTool('send_email', args);
  expect(underLimit.isError, underLimit.text).toBeFalsy();
  expect(requests).toHaveLength(1);

  truncateSync(ordinaryPath, 1_600_000);
  truncateSync(imagePath, 1_600_000);
  const combined = await mcp.callTool('create_draft', { ...sends(), attachments: [{ path: ordinaryPath }, { path: imagePath }] });
  expect(combined.isError).toBe(true);
  expect(combined.text).toContain('smaller or fewer files');
  expect(combined.text).toContain('further update_draft calls');
  expect(requests).toHaveLength(1);
});

it('maps a Graph 413 to size guidance', async () => {
  const mcp = await connect();
  respond = () => fail(413);
  const result = await mcp.callTool('send_email', { ...sends(), attachments: [{ path: ordinaryPath }] });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('smaller or fewer files');
});

it('lists every page of attachments with the metadata-only select and an encoded message ID', async () => {
  const mcp = await connect();
  const encoded = collection.replace('draft-1', 'draft-1%3D');
  const literal = collection.replace('draft-1', 'draft-1=');
  respond = ({ method, url }) => {
    if (method !== 'GET') return undefined;
    if (url.pathname === literal) {
      expect(url.searchParams.get('$skiptoken')).toBe('page+2=');
      return HttpResponse.json({ value: existing.slice(2) });
    }
    expect(url.pathname).toBe(encoded);
    expect(url.searchParams.get('$select')).toBe(select);
    return HttpResponse.json({
      value: existing.slice(0, 2), '@odata.nextLink': `${graph}${literal}?$skiptoken=page%2B2%3D`,
    });
  };
  const id = 'draft-1=';
  const list = await mcp.callTool('list_attachments', { id });
  expect(list.isError, list.text).toBeFalsy();
  expect(list.json).toMatchObject({ messageId: id, count: 3, attachments: existing.map(({ id }) => ({ id })) });
  expect(sequence()).toEqual([`GET ${encoded}`, `GET ${literal}`]);
});

it('keeps existing file references and retries only the rejected PATCH', async () => {
  const mcp = await connect();
  let patches = 0;
  respond = ({ method }) => method === 'PATCH' && patches++ === 0 ? fail(401) : undefined;
  const kept = '<img src="cid:native%40outlook.example"><img src="cid:ordinary"><blockquote><img src="cid:image001.png@example.com"></blockquote>';
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html + fakeReferences + kept,
    attachments: [inline(), { path: ordinaryPath }],
  });
  expect(result.isError, result.text).toBeFalsy();
  expect(result.json).toMatchObject({ message: 'Draft updated' });
  expect(sequence()).toEqual([draftCheck, `POST ${collection}`, `POST ${collection}`, `PATCH ${draft}`, `PATCH ${draft}`]);
  const body = requests[3].body!.body as { contentType: string; content: string };
  expect(body.content.endsWith(kept)).toBe(true);
  assertInline(requests[1].body as Record<string, string>, { ...body, content: body.content.slice(0, -kept.length) });
  assertOrdinary(requests[2].body as Record<string, string>);
  expect(requests[4].body).toEqual(requests[3].body);
});

// Outlook can delete an inline file itself once the saved body stops showing it. A clean-up here would
// need reads that can fail the edit, and could delete a picture that a later edit put back.
it.each([
  ['plain text', 'Just fixing a typo.', []],
  ['HTML without the old picture', '<p>No picture now</p>', []],
  ['a new picture in place of the old one', html + fakeReferences, [draftCheck, `POST ${collection}`]],
])('saves a body of %s without looking up or deleting old pictures', async (_change, body, uploads) => {
  const mcp = await connect();
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body, ...(uploads.length && { attachments: [inline()] }),
  });
  expect(result.isError, result.text).toBeFalsy();
  expect(result.json).toMatchObject({ message: 'Draft updated' });
  expect(sequence()).toEqual([...uploads, `PATCH ${draft}`]);
  const saved = requests.at(-1)!.body!.body as { contentType: string; content: string };
  if (uploads.length) assertInline(requests[1].body as Record<string, string>, saved);
  else expect(saved).toEqual({ contentType: body.includes('<') ? 'HTML' : 'Text', content: body });
});

it('saves a body edit while Outlook cannot list attachments', async () => {
  const mcp = await connect();
  respond = ({ method }) => method === 'GET' ? fail(502) : undefined;
  const result = await mcp.callTool('update_draft', { id: 'draft-1=', body: 'Just fixing a typo.' });
  expect(result.isError, result.text).toBeFalsy();
  expect(sequence()).toEqual([`PATCH ${draft}%3D`]);
});

it.each([
  ['has been sent', () => HttpResponse.json({ id: 'draft-1', isDraft: false })],
  ['cannot be checked', () => fail(404)],
])('adds no file to a message that %s', async (_state, reply) => {
  const mcp = await connect();
  respond = ({ method }) => method === 'GET' ? reply() : undefined;
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: html, attachments: [inline()] });
  expect(result.isError).toBe(true);
  expect(sequence()).toEqual([draftCheck]);
  expect(requests[0].url.searchParams.get('$select')).toBe('isDraft');
  if (_state === 'has been sent') expect(result.text).toContain('This message is not a draft, so nothing was changed.');
});

it('returns structured auth_required after two 401s on the first attachment-only upload', async () => {
  const mcp = await connect();
  respond = ({ method }) => method === 'POST' ? fail(401) : undefined;
  const result = await mcp.callTool('update_draft', { id: 'draft-1', attachments: [{ path: ordinaryPath }] });
  expect(result.isError).toBe(true);
  expect(result.json).toMatchObject({
    status: 'auth_required', reason: 'token_expired', user_action: { id: 'microsoft.connect_account' },
  });
  expect(sequence()).toEqual([draftCheck, `POST ${collection}`, `POST ${collection}`]);
});

it.each([403, 413])('reports partial upload progress with safe guidance for HTTP %i', async status => {
  const mcp = await connect();
  respond = () => requests.length === 3 ? fail(status) : undefined;
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', attachments: [{ path: ordinaryPath }, { path: ordinaryPath }],
  });
  expect(result.isError).toBe(true);
  expect(sequence()).toEqual([draftCheck, `POST ${collection}`, `POST ${collection}`]);
  expect(result.json).toMatchObject({ error: expect.stringContaining('1 of 2 new attachments were confirmed uploaded.') });
  if (status === 403) {
    expect(result.json).toMatchObject({
      error: expect.stringContaining('<untrusted-content source="microsoft-mail:graph-error">'),
    });
    expect(result.text).toContain('An administrator may need to grant the permission');
    expect(result.text).not.toContain('disconnecting and reconnecting');
  } else {
    expect(result.text).toContain('further update_draft calls');
    expect(result.text).not.toContain('<untrusted-content');
  }
});

it.each(['upload', 'patch', 'response'])('reports draft progress after a failed %s', async stage => {
  const mcp = await connect();
  let uploads = 0;
  respond = ({ method }) => {
    if (method === 'POST' && ++uploads === 2 && stage === 'upload') return fail(400);
    if (method === 'PATCH' && stage === 'patch') return fail(400);
    if (method === 'PATCH' && stage === 'response') return HttpResponse.json({ subject: 'No ID' });
  };
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html, attachments: [inline(), { path: ordinaryPath }],
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('Inspect the draft in Outlook before retrying');
  expect(result.text).not.toMatch(/removed/i);
  const posts = [draftCheck, `POST ${collection}`, `POST ${collection}`];
  expect(sequence()).toEqual(stage === 'upload' ? posts : [...posts, `PATCH ${draft}`]);
  expect(result.text).toContain({
    upload: '1 of 2 new attachments were confirmed uploaded. The draft fields were left alone.',
    patch: '2 of 2 new attachments were confirmed uploaded. The draft field update could not be confirmed.',
    response: '2 of 2 new attachments were confirmed uploaded. The draft fields were updated.',
  }[stage]);
});

it.each([
  ['consent', 'The app needs consent for this.'],
  ['a tenant rule', 'The tenant does not allow this.'],
])('does not ask for a new sign-in when %s blocks the save after an upload', async (_cause, message) => {
  const mcp = await connect();
  respond = ({ method }) => method === 'PATCH'
    ? HttpResponse.json({ error: { code: 'Forbidden', message } }, { status: 403 }) : undefined;
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: html, attachments: [inline()] });
  expect(result.isError).toBe(true);
  expect(result.json).toMatchObject({
    error: expect.stringMatching(/^1 of 1 new attachments were confirmed uploaded\..*An administrator may need to grant the permission/s),
    action_required: expect.stringMatching(/^Inspect the draft in Outlook before retrying\./),
  });
});

it('asks for a new sign-in, with the upload progress, when the sign-in runs out after an upload', async () => {
  const mcp = await connect();
  vi.stubEnv('MICROSOFT_DISABLE_REFRESH', '1');
  const tokenPath = join(cfg.configPath, 'credentials', `${cfg.sanitisedEmail}.token.json`);
  respond = ({ method }) => {
    if (method !== 'PATCH') return undefined;
    const token = JSON.parse(readFileSync(tokenPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(tokenPath, JSON.stringify({ ...token, expires_at: 1 }));
    return fail(401);
  };
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: html, attachments: [inline()] });
  expect(result.isError).toBe(true);
  expect(sequence()).toEqual([draftCheck, `POST ${collection}`, `PATCH ${draft}`]);
  expect(result.json).toMatchObject({
    error: '1 of 1 new attachments were confirmed uploaded. The draft field update could not be confirmed. Microsoft needs a new sign-in.',
    action_required: expect.stringMatching(/^Reconnect the Microsoft account first\. Inspect the draft in Outlook before retrying\./),
  });
});

it('does not upload anything when a later local file fails validation', async () => {
  const mcp = await connect();
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html, attachments: [inline(), { path: join(workspace, 'missing.txt') }],
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('Attachment 2');
  expect(requests).toHaveLength(0);
});

it('follows a next link that names the mailbox by user ID', async () => {
  const mcp = await connect();
  const keyed = "/v1.0/users('user-1')/messages('draft-1')/attachments";
  respond = ({ url }) => url.pathname === collection
    ? HttpResponse.json({ value: existing.slice(0, 2), '@odata.nextLink': `${graph}${keyed}?$skiptoken=page2` })
    : HttpResponse.json({ value: existing.slice(2) });
  const list = await mcp.callTool('list_attachments', { id: 'draft-1' });
  expect(list.isError, list.text).toBeFalsy();
  expect(list.json).toMatchObject({ count: 3 });
  expect(sequence()).toEqual([`GET ${collection}`, `GET ${keyed}`]);
});

it('rejects a next link to another host', async () => {
  const mcp = await connect();
  respond = () => HttpResponse.json({ value: [], '@odata.nextLink': 'https://graph.example.com/v1.0/me/messages/draft-1/attachments' });
  const result = await mcp.callTool('list_attachments', { id: 'draft-1' });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('unexpected attachment page link');
  expect(sequence()).toEqual([`GET ${collection}`]);
});

it('keeps a metadata-only edit to one PATCH and supports the threaded draft flow', async () => {
  const mcp = await connect();
  expect((await mcp.callTool('update_draft', { id: 'draft-1', subject: 'Edited' })).isError).toBeFalsy();
  expect(sequence()).toEqual([`PATCH ${draft}`]);
  expect(requests[0].body).toEqual({ subject: 'Edited' });

  const reply = await mcp.callTool('create_reply_draft', { id: 'message-1' });
  expect(reply.isError, reply.text).toBeFalsy();
  expect(reply.json).toMatchObject({ draftId: 'draft-1' });
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: html + fakeReferences, attachments: [inline()] });
  expect(result.isError, result.text).toBeFalsy();
  expect((await mcp.callTool('send_draft', { id: 'draft-1' })).isError).toBeFalsy();
  expect(sequence()).toEqual([
    `PATCH ${draft}`, 'POST /v1.0/me/messages/message-1/createReply',
    draftCheck, `POST ${collection}`, `PATCH ${draft}`, `POST ${draft}/send`,
  ]);
  assertInline(requests[3].body as Record<string, string>, requests[4].body!.body as { contentType: string; content: string });
});
