import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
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
const select = 'id,name,contentType,isInline,size,microsoft.graph.fileAttachment/contentId';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64');
const ordinary = Buffer.from('ordinary attachment\n');
const capabilities = { experimental: { 'files/readModes': { version: 1 } } };
const fileType = '#microsoft.graph.fileAttachment';
const existing = [
  { id: 'keep', '@odata.type': fileType, isInline: true, contentId: 'native@outlook.example' },
  { id: 'ordinary', '@odata.type': fileType, isInline: false, contentId: 'ordinary' },
  { id: 'not-file', '@odata.type': '#microsoft.graph.itemAttachment', isInline: true },
];
const retired = { id: 'old/id', '@odata.type': fileType, isInline: true, contentId: 'old-chart@outlook.example' };
const oldImage = '<img src="cid:old-chart%40outlook.example">';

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

function sequence() {
  return requests.map(({ method, url }) => `${method} ${url.pathname}`);
}

function fail(status: number) {
  return HttpResponse.json({ error: { code: 'TestError', message: 'Graph rejected the request.' } }, { status });
}

function currentBody(url: URL, content: string, contentType = 'html') {
  expect(url.searchParams.get('$select')).toBe('body');
  return HttpResponse.json({ body: { contentType, content } });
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
  expect(requests).toHaveLength(1);
  const { body } = requests[0];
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

it('lists attachments and updates the body with the derived contentId select and an encoded message ID', async () => {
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

  const listResponse = respond;
  respond = (request) => request.method === 'GET' && request.url.pathname === `${draft}%3D`
    ? currentBody(request.url, '<p>Previous body</p>') : listResponse(request);
  const update = await mcp.callTool('update_draft', { id, body: '<p>New body</p>' });
  expect(update.isError, update.text).toBeFalsy();
  expect(sequence()).toEqual([
    `GET ${encoded}`, `GET ${literal}`, `GET ${encoded}`, `GET ${literal}`,
    `GET ${draft}%3D`, `PATCH ${draft}%3D`,
  ]);
});

it('retains existing file references, removes a replaced inline image and retries only the rejected PATCH', async () => {
  const mcp = await connect();
  let patches = 0;
  const retain = '<img src="cid:native%40outlook.example"><img src="cid:ordinary">';
  respond = ({ method, url }) => {
    if (method === 'GET') {
      if (url.pathname === draft) return currentBody(url, oldImage + retain);
      expect(url.pathname).toBe(collection);
      if (url.searchParams.get('$skiptoken') === 'page+2=') return HttpResponse.json({ value: [retired] });
      expect(url.searchParams.get('$select')).toBe(select);
      return HttpResponse.json({
        value: existing, '@odata.nextLink': `${graph}${collection}?$skiptoken=page%2B2%3D`,
      });
    }
    if (method === 'PATCH' && patches++ === 0) return fail(401);
  };
  const kept = `${retain}<blockquote><img src="cid:image001.png@example.com"></blockquote>`;
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html + fakeReferences + kept,
    attachments: [inline(), { path: ordinaryPath }],
  });
  expect(result.isError, result.text).toBeFalsy();
  expect(result.json).toMatchObject({ message: 'Draft updated. Removed 1 inline image.' });
  expect(sequence()).toEqual([
    `GET ${collection}`, `GET ${collection}`, `GET ${draft}`, `POST ${collection}`, `POST ${collection}`,
    `PATCH ${draft}`, `PATCH ${draft}`, `DELETE ${collection}/old%2Fid`,
  ]);
  const body = requests[5].body!.body as { contentType: string; content: string };
  expect(body.content.endsWith(kept)).toBe(true);
  assertInline(requests[3].body as Record<string, string>, { ...body, content: body.content.slice(0, -kept.length) });
  assertOrdinary(requests[4].body as Record<string, string>);
  expect(requests[6].body).toEqual(requests[5].body);
});

it.each([
  '<table background="cid:old-chart@outlook.example"></table>',
  '<p style="background: url(cid:old-chart%40outlook.example)">100%</p>',
  '<!--[if mso]><v:imagedata src="cid:old-chart%40outlook.example"/><![endif]-->',
  '<!-- old-chart@outlook.example -->',
  '<table background="cid:OLD-Chart@outlook.example"></table>',
  '<table background="cid:old-chart@\noutlook.example"></table>',
  '<table background="cid:old-chart%4\n0outlook.example"></table>',
  '<table background="cid:old-chart%4&#10;0outlook.example"></table>',
  '<table background="cid:old-chart%4&NewLine;0outlook.example"></table>',
  '<table background="c&Tab;id:old&#45;chart&commat;outlook&period;example"></table>',
])('keeps an unseen inline PDF and an image still referenced by %s', async body => {
  const mcp = await connect();
  const pdf = { ...retired, id: 'pdf', contentId: 'document@outlook.example', contentType: 'application/pdf' };
  respond = ({ method, url }) => {
    if (method === 'GET') {
      if (url.pathname === draft) return currentBody(url, oldImage);
      return HttpResponse.json({ value: [retired, pdf] });
    }
  };
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body });
  expect(result.isError, result.text).toBeFalsy();
  expect(result.json).toMatchObject({ message: 'Draft updated' });
  expect(sequence()).toEqual([`GET ${collection}`, `GET ${draft}`, `PATCH ${draft}`]);
});

it('returns structured auth_required after two 401s on the first attachment-only upload', async () => {
  const mcp = await connect();
  respond = () => fail(401);
  const result = await mcp.callTool('update_draft', { id: 'draft-1', attachments: [{ path: ordinaryPath }] });
  expect(result.isError).toBe(true);
  expect(result.json).toMatchObject({
    status: 'auth_required', reason: 'token_expired', user_action: { id: 'microsoft.connect_account' },
  });
  expect(sequence()).toEqual([`POST ${collection}`, `POST ${collection}`]);
});

it.each([403, 413])('reports partial upload progress with safe guidance for HTTP %i', async status => {
  const mcp = await connect();
  respond = () => requests.length === 2 ? fail(status) : undefined;
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', attachments: [{ path: ordinaryPath }, { path: ordinaryPath }],
  });
  expect(result.isError).toBe(true);
  expect(sequence()).toEqual([`POST ${collection}`, `POST ${collection}`]);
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

it.each([
  ['swapped', html],
  ['removed', '<p>No picture now</p>'],
])('succeeds when Outlook already deleted the picture that was %s', async (_change, body) => {
  const mcp = await connect();
  respond = ({ method, url }) => {
    if (method === 'GET') {
      if (url.pathname === draft) return currentBody(url, oldImage);
      return HttpResponse.json({ value: [retired] });
    }
    if (method === 'DELETE') return fail(404);
  };
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body, ...(body === html && { attachments: [inline()] }),
  });
  expect(sequence().at(-1)).toBe(`DELETE ${collection}/old%2Fid`);
  expect(result.isError, result.text).toBeFalsy();
  expect(result.json).toMatchObject({ message: 'Draft updated. Removed 1 inline image.' });
});

it('removes the other old pictures when Outlook already deleted one', async () => {
  const mcp = await connect();
  const other = { ...retired, id: 'old-2', contentId: 'old-chart-2@outlook.example' };
  respond = ({ method, url }) => {
    if (method === 'GET') {
      if (url.pathname === draft) return currentBody(url, `${oldImage}<img src="cid:old-chart-2%40outlook.example">`);
      return HttpResponse.json({ value: [retired, other] });
    }
    if (method === 'DELETE' && url.pathname.endsWith('old%2Fid')) return fail(404);
  };
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: '<p>No pictures now</p>' });
  expect(result.isError, result.text).toBeFalsy();
  expect(sequence().slice(-2)).toEqual([`DELETE ${collection}/old%2Fid`, `DELETE ${collection}/old-2`]);
  expect(result.json).toMatchObject({ message: 'Draft updated. Removed 2 inline images.' });
});

it.each(['upload', 'patch', 'cleanup'])('reports draft progress after a failed %s', async stage => {
  const mcp = await connect();
  let uploads = 0;
  respond = ({ method, url }) => {
    if (method === 'GET') {
      if (url.pathname === draft) return currentBody(url, oldImage);
      return HttpResponse.json({ value: [retired] });
    }
    if (method === 'POST' && ++uploads === 2 && stage === 'upload') return fail(400);
    if (method === 'PATCH' && stage === 'patch') return fail(400);
    if (method === 'DELETE' && stage === 'cleanup') return fail(400);
  };
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html, attachments: [inline(), { path: ordinaryPath }],
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('Inspect the draft in Outlook before retrying');
  const prefix = [`GET ${collection}`, `GET ${draft}`, `POST ${collection}`, `POST ${collection}`];
  if (stage === 'upload') {
    expect(sequence()).toEqual(prefix);
    expect(result.text).toContain('1 of 2 new attachments were confirmed uploaded. The draft fields were left alone. No old attachments were removed.');
  } else if (stage === 'patch') {
    expect(sequence()).toEqual([...prefix, `PATCH ${draft}`]);
    expect(result.text).toContain('2 of 2 new attachments were confirmed uploaded. The draft field update could not be confirmed. No old attachments were removed.');
  } else {
    expect(sequence()).toEqual([...prefix, `PATCH ${draft}`, `DELETE ${collection}/old%2Fid`]);
    expect(result.text).toContain('The draft fields were updated. 0 of 1 old inline images were confirmed removed.');
  }
});

it('does not upload anything when a later local file fails validation', async () => {
  const mcp = await connect();
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html, attachments: [inline(), { path: join(workspace, 'missing.txt') }],
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('Attachment 2');
  expect(sequence()).toEqual([`GET ${collection}`]);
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

it('removes nothing when the previous body was plain text', async () => {
  const mcp = await connect();
  respond = ({ method, url }) => {
    if (method !== 'GET') return undefined;
    return url.pathname === draft ? currentBody(url, oldImage, 'text') : HttpResponse.json({ value: [retired] });
  };
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: '<p>New body</p>' });
  expect(result.isError, result.text).toBeFalsy();
  expect(sequence()).toEqual([`GET ${collection}`, `GET ${draft}`, `PATCH ${draft}`]);
});

it('writes nothing when the previous body cannot be read', async () => {
  const mcp = await connect();
  respond = ({ url }) => url.pathname === draft ? fail(400) : HttpResponse.json({ value: [retired] });
  const result = await mcp.callTool('update_draft', {
    id: 'draft-1', body: html, attachments: [inline()],
  });
  expect(result.isError).toBe(true);
  expect(sequence()).toEqual([`GET ${collection}`, `GET ${draft}`]);
});

it('rejects a next link to another host before writing', async () => {
  const mcp = await connect();
  respond = () => HttpResponse.json({ value: [], '@odata.nextLink': 'https://graph.example.com/v1.0/me/messages/draft-1/attachments' });
  const result = await mcp.callTool('update_draft', { id: 'draft-1', body: 'New text' });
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
    `PATCH ${draft}`, 'POST /v1.0/me/messages/message-1/createReply', `GET ${collection}`,
    `POST ${collection}`, `PATCH ${draft}`, `POST ${draft}/send`,
  ]);
  assertInline(requests[3].body as Record<string, string>, requests[4].body!.body as { contentType: string; content: string });
});
