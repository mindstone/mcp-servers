import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HubSpotClient, setHubSpotClient } from '../src/api/hubspot-client.js';
import { HubSpotServer } from '../src/tools/server.js';
import { unwrapUntrustedJsonStrings } from '../src/untrusted-content.js';

const accounts = vi.hoisted(() => ({
  getAccounts: vi.fn(),
  getCurrentAccountEmail: vi.fn(),
  hasConfiguredAccountEmail: vi.fn(),
  loadToken: vi.fn(),
}));
vi.mock('../src/modules/accounts/manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/accounts/manager.js')>(),
  getAccountManager: () => accounts,
}));

const account = 'marketing@example.com';
const emailId = '4242';
const collection = '/marketing/v3/emails';
const detail = `${collection}/${emailId}`;
const publish = `/marketing/emails/2026-09/${emailId}/publish`;
const readTool = 'get_hubspot_marketing_email';
const sendTool = 'send_hubspot_marketing_email';
const draftTool = 'mutate_hubspot_marketing_email_draft';
const from = { fromName: 'Acme', replyTo: 'sales@example.com', customReplyTo: 'help@example.com' };
const content = {
  templatePath: '@hubspot/email/dnd/plain_text.html',
  plainTextVersion: 'A new way to organise your work.',
  widgets: { main: { body: { html: '<p>A new way to organise your work.</p>' } } },
};
const draft = {
  id: emailId, state: 'DRAFT', type: 'BATCH_EMAIL', isPublished: false, isTransactional: false,
  sendOnPublish: true, subcategory: 'batch', updatedAt: '2020-11-30T18:44:20.384Z',
  publishDate: '2020-11-30T18:44:20.387Z',
  subject: 'Product update', name: 'November campaign', from, content,
  to: {
    contactIds: {}, contactIlsLists: { include: [5, 6], exclude: [1] },
    suppressGraymail: true, limitSendFrequency: false,
  },
};
const reviewed = {
  emailId, updatedAt: draft.updatedAt, subject: draft.subject, from,
  lists: { include: ['6', '5'], exclude: ['1'] },
  suppressGraymail: true, limitSendFrequency: false,
};
const draftFields = { name: draft.name, subject: draft.subject, from, content, audience: { lists: reviewed.lists } };
const providerContent = {
  templatePath: content.templatePath,
  widgets: { ...content.widgets, preview: { body: { value: 'A preview.' } } },
};
const providerDraft = {
  ...draft, isTransactional: undefined, archived: false, isAb: false, workflowNames: [],
  createdAt: draft.updatedAt, content: providerContent, to: { contactIds: {}, contactIlsLists: {} },
};
const emptyAudienceDraftFields = { ...draftFields, content: providerContent, audience: { lists: { include: [], exclude: [] } } };
const noContent = () => new Response(null, { status: 204 });
type WireRequest = { endpoint: string; body: unknown; auth: string | null; redirect: RequestRedirect };
let client: Client;
let server: Server;
let current: Record<string, unknown>;
let wire: WireRequest[];
let writeReply: () => Response;
let readStatus: number;

beforeEach(async () => {
  vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', account);
  accounts.getAccounts.mockResolvedValue([{ email: account, scopeTier: 'full' }]);
  accounts.getCurrentAccountEmail.mockResolvedValue(account);
  accounts.hasConfiguredAccountEmail.mockResolvedValue(true);
  accounts.loadToken.mockResolvedValue({ access_token: 'fixture-only', expires_at: Date.now() + 3_600_000 });
  setHubSpotClient(new HubSpotClient('unused-test-token'));
  current = structuredClone(draft);
  wire = [];
  writeReply = noContent;
  readStatus = 200;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    const endpoint = new URL(url);
    expect(endpoint.origin).toBe('https://api.hubapi.com');
    wire.push({
      endpoint: `${req.method} ${endpoint.pathname}${endpoint.search}`,
      body: req.body ? await req.json() : undefined, auth: req.headers.get('authorization'), redirect: req.redirect,
    });
    if (req.method === 'GET') {
      expect(endpoint.pathname).toBe(detail);
      return Response.json(current, { status: readStatus });
    }
    return writeReply();
  });
  client = new Client({ name: 'hubspot-marketing-test', version: '1.0.0' });
  server = (new HubSpotServer() as unknown as { server: Server }).server;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
});

afterEach(async () => {
  await client.close();
  await server.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const items = result.content as Array<{ text: string }>;
  return { isError: result.isError === true, result: JSON.parse(items[0].text) };
}

async function readDraft() {
  const read = await call(readTool, { emailId });
  expect(read.isError).toBe(false);
  expect(read.result.content).toEqual(expect.objectContaining({
    widgets: expect.objectContaining({ main: expect.any(Object) }),
  }));
  expect(read.result.contentDigest).toMatch(/^[a-f0-9]{64}$/u);
  const { id, updatedAt, subject, from, contentDigest } = unwrapUntrustedJsonStrings(read.result);
  return { ...reviewed, emailId: id, updatedAt, subject, from, contentDigest };
}

const endpoints = () => wire.map(request => request.endpoint);
const mutations = () => wire.filter(({ endpoint }) => !endpoint.startsWith('GET '));

it('reads the v3 draft and publishes exactly once without a body or redirect', async () => {
  const args = await readDraft();
  const result = await call(sendTool, args);
  expect(result).toMatchObject({ isError: false, result: { emailId, publishAccepted: true } });
  expect(result.result.message).toMatch(/delivery is unverified/i);
  expect(endpoints()).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`, `POST ${publish}`]);
  expect(mutations()).toEqual([{ endpoint: `POST ${publish}`, body: undefined, redirect: 'error', auth: 'Bearer fixture-only' }]);
});

it('preserves exact large ILS string IDs with omitted contactIds and an empty legacy list', async () => {
  current.to = { contactIlsLists: { include: ['9007199254740993'] }, contactLists: {}, limitSendFrequency: true };
  expect(await call(sendTool, {
    ...await readDraft(), lists: { include: ['9007199254740993'], exclude: [] },
    limitSendFrequency: true, suppressGraymail: undefined,
  })).toMatchObject({ isError: false });
  expect(mutations()).toHaveLength(1);
});

it('keeps provider content inside the tool response data even when it resembles an MCP envelope', async () => {
  current.content = [{ type: 'text', text: 'provider content' }];
  const { isError, result } = await call(readTool, { emailId });
  expect(isError).toBe(false);
  expect(result).toHaveProperty('id', emailId);
  expect(result.content).toHaveLength(1);
  expect(result).not.toHaveProperty('contentDigest');
});

it.each([
  ['different email ID', { id: '42' }],
  ['new revision', { updatedAt: '2020-11-30T18:45:20.384Z' }],
  ['different subject', { subject: 'Another subject' }],
  ['different sender', { from: { ...from, fromName: 'Another sender' } }],
  ['changed custom reply destination', { from: { ...from, customReplyTo: 'other@example.com' } }],
  ['unexpected sender field', { from: { ...from, unexpectedRouting: true } }],
  ['changed HTML with the original revision', { content: { ...content, widgets: { another: { body: { html: '<p>Changed.</p>' } } } } }],
  ['different included list', { to: { ...draft.to, contactIlsLists: { include: [5, 7], exclude: [1] } } }],
  ['different excluded list', { to: { ...draft.to, contactIlsLists: { include: [5, 6], exclude: [2] } } }],
  ['same list IDs in another namespace', { to: { ...draft.to, contactIlsLists: undefined, contactLists: draft.to.contactIlsLists } }],
  ['mixed list namespaces', { to: { ...draft.to, contactLists: { exclude: [1] } } }],
  ['individual inclusions', { to: { ...draft.to, contactIds: { include: [90] } } }],
  ['individual exclusions', { to: { ...draft.to, contactIds: { exclude: [90] } } }],
  ['unexpected source', { to: { ...draft.to, recipientEmails: [] } }],
  ['unexpected field within contactIds', { to: { ...draft.to, contactIds: { unrecognised: [] } } }],
  ['absent included lists', { to: { ...draft.to, contactIlsLists: { exclude: [1] } } }],
  ['unsafe numeric list ID', { to: { ...draft.to, contactIlsLists: { include: [Number.MAX_SAFE_INTEGER + 1], exclude: [1] } } }],
  ['duplicate normalised ID', { to: { ...draft.to, contactIlsLists: { include: [5, '5'], exclude: [1] } } }],
  ['different graymail flag', { to: { ...draft.to, suppressGraymail: false } }],
  ['different frequency flag', { to: { ...draft.to, limitSendFrequency: true } }],
  ['missing provider graymail flag', { to: { ...draft.to, suppressGraymail: undefined } }],
  ['missing provider frequency flag', { to: { ...draft.to, limitSendFrequency: undefined } }],
  ['invalid targeting flag', { to: { ...draft.to, suppressGraymail: 'false' } }],
  ['scheduling flag', { sendOnPublish: false }],
  ['scheduled state', { state: 'SCHEDULED' }],
  ['sent state', { state: 'PUBLISHED', isPublished: true }],
  ['previous publication', { unpublishedAt: '2020-11-30T18:44:20.387Z' }],
  ['archived', { archived: true }],
  ['A/B', { isAb: true }],
  ['A/B metadata', { testing: {} }],
  ['automation', { workflowNames: ['Send automatically'] }],
  ['automated type', { type: 'AUTOMATED_EMAIL' }],
  ['transactional', { isTransactional: true }],
])('refuses %s before the publish request', async (_label, patch) => {
  const args = await readDraft();
  current = { ...current, ...patch };
  expect(await call(sendTool, args)).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(endpoints()).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`]);
});

it('explains why HubSpot must send a draft when the transactional flag is omitted', async () => {
  const args = await readDraft();
  current = { ...current, isTransactional: undefined };
  expect(await call(sendTool, args)).toMatchObject({
    isError: true,
    result: {
      errorCode: 'INVALID_ARGUMENTS',
      error: 'HubSpot did not confirm this is a non-transactional draft. Use HubSpot to send it.',
      writeOutcome: 'not_sent',
    },
  });
  expect(endpoints()).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`]);
});

it.each([{ suppressGraymail: undefined }, { limitSendFrequency: undefined }])('refuses omission of a present review flag (%j)', async omission => {
  expect(await call(sendTool, { ...await readDraft(), ...omission })).toMatchObject({
    isError: true, result: { writeOutcome: 'not_sent' },
  });
  expect(mutations()).toHaveLength(0);
});

it.each([
  { emailId: '../other' }, { emailId: 38175169118 }, { emailId: '0001' },
  { lists: { include: [], exclude: [] } }, { lists: { include: ['1e3'], exclude: [] } },
  { lists: { include: ['5', '5'], exclude: [] } }, { listNamespace: 'contactIds' },
  { updatedAt: 'today' }, { contentDigest: '' }, { to: {} },
])('refuses invalid review inputs without a provider request (%j)', async patch => {
  const args = await readDraft();
  wire = [];
  expect(await call(sendTool, { ...args, ...patch })).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(wire).toEqual([]);
});

it('exposes factual bulk delivery metadata and refuses both writes on the selected read-only account', async () => {
  const args = await readDraft();
  const full = (await client.listTools()).tools;
  for (const name of [sendTool, draftTool]) {
    expect(full.find(tool => tool.name === name)).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    });
  }
  const send = full.find(tool => tool.name === sendTool);
  expect(send?.description).toContain('immediate bulk external delivery');
  expect(send?.inputSchema.properties).toMatchObject({
    suppressGraymail: { type: 'boolean' }, limitSendFrequency: { type: 'boolean' },
  });
  expect(send?.inputSchema.properties).not.toHaveProperty('listNamespace');
  accounts.getAccounts.mockResolvedValue([
    { email: 'other@example.com', scopeTier: 'full' }, { email: account, scopeTier: 'readonly' },
  ]);
  const readonly = (await client.listTools()).tools.map(tool => tool.name);
  expect(readonly).toContain(readTool);
  for (const [tool, input] of [[sendTool, args], [draftTool, { operation: 'delete', emailId }]] as const) {
    expect(readonly).not.toContain(tool);
    expect(await call(tool, input)).toMatchObject({ isError: true, result: { errorCode: 'TOOL_NOT_AVAILABLE' } });
  }
  expect(endpoints()).toEqual([`GET ${detail}`]);
});

it.each([400, 401, 403, 404, 429])('reports HTTP %s as a definite rejection and never repeats it', async status => {
  const args = await readDraft();
  writeReply = () => Response.json({ category: 'VALIDATION_ERROR' }, { status });
  expect(await call(sendTool, args)).toMatchObject({ isError: true, result: { writeOutcome: 'rejected' } });
  expect(endpoints()).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`, `POST ${publish}`]);
});

it.each([true, false])('keeps read and draft 403 guidance independent of publishing (named scope: %s)', async named => {
  const denial = {
    category: named ? 'MISSING_SCOPES' : 'FORBIDDEN',
    ...(named && { context: { requiredGranularScopes: ['content'] } }),
  };
  current = denial;
  readStatus = 403;
  writeReply = () => Response.json(denial, { status: 403 });
  for (const response of [
    await call(readTool, { emailId }),
    await call(draftTool, { operation: 'create', draft: draftFields }),
  ]) {
    expect(response.isError).toBe(true);
    expect(response.result.suggestion).toContain(named ? 'missing permissions: content' : "reconnecting won't add it on its own");
    expect(response.result.suggestion).toContain('HubSpot administrator');
    expect(response.result.suggestion).not.toMatch(/paid Marketing Hub|publishing requires/);
  }
  expect(endpoints()).toEqual([`GET ${detail}`, `POST ${collection}`]);
});

it('names the publishing plan in a 403 without assuming a missing grant', async () => {
  const args = await readDraft();
  writeReply = () => Response.json({ category: 'FORBIDDEN' }, { status: 403 });
  expect(await call(sendTool, args)).toMatchObject({
    isError: true, result: { suggestion: expect.stringContaining('Marketing Hub Enterprise or the Transactional Email Add-On') },
  });
  expect(mutations()).toHaveLength(1);
});

it.each([
  ['5xx', () => new Response('error', { status: 502 })],
  ['gateway timeout', () => new Response('error', { status: 408 })],
  ['empty 200', () => new Response(null, { status: 200 })],
  ['malformed success', () => new Response('{', { status: 202 })],
  ['transport failure', () => { throw new TypeError('fetch failed'); }],
] as const)('reports an ambiguous %s, checks status and never repeats the POST', async (_label, response) => {
  const args = await readDraft();
  writeReply = () => {
    current = { ...draft, isPublished: true, state: 'PUBLISHED' };
    return response();
  };
  expect(await call(sendTool, args)).toMatchObject({
    isError: true, result: { writeOutcome: 'unknown', currentStatus: expect.stringMatching(/published.*unverified/i) },
  });
  expect(endpoints()).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`, `POST ${publish}`, `GET ${detail}`]);
});

it('reports a failed preflight as not sent', async () => {
  const args = await readDraft();
  readStatus = 403;
  expect(await call(sendTool, args)).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(mutations()).toHaveLength(0);
});

it('creates an ordinary draft with only documented body fields and never publishes it', async () => {
  writeReply = () => Response.json(draft, { status: 201 });
  expect(await call(draftTool, { operation: 'create', draft: draftFields })).toMatchObject({
    isError: false, result: { emailId, operation: 'create', state: 'DRAFT' },
  });
  expect(wire).toEqual([{
    endpoint: `POST ${collection}`, auth: 'Bearer fixture-only', redirect: 'error', body: {
      state: 'DRAFT', subcategory: 'batch', sendOnPublish: true,
      name: draft.name, subject: draft.subject, from, content,
      to: { contactIlsLists: reviewed.lists },
    },
  }]);
});

it('round trips a legacy batch draft without plaintext or the optional transactional flag', async () => {
  writeReply = () => Response.json(providerDraft, { status: 201 });
  expect(await call(draftTool, { operation: 'create', draft: emptyAudienceDraftFields })).toMatchObject({
    isError: false, result: { emailId, operation: 'create', state: 'DRAFT' },
  });
  current = providerDraft;
  expect(await call(readTool, { emailId })).toMatchObject({ isError: false });

  const widgets = { ...providerContent.widgets, main: { body: { html: '<p>Edited.</p>' } } };
  const editedContent = { ...providerContent, widgets };
  current = { ...providerDraft, content: { ...providerContent, plainTextVersion: 'Existing copy' } };
  writeReply = () => Response.json({ ...providerDraft, content: editedContent });
  expect(await call(draftTool, { operation: 'update', emailId, draft: { content: { widgets } } })).toMatchObject({
    isError: false, result: { emailId, operation: 'update', state: 'DRAFT' },
  });
  expect(mutations()[1].body).toEqual({ content: { ...editedContent, plainTextVersion: 'Existing copy' } });
  current = { ...providerDraft, content: editedContent };
  writeReply = noContent;
  expect(await call(draftTool, { operation: 'delete', emailId })).toMatchObject({
    isError: false, result: { emailId, deleted: true },
  });
  expect(endpoints()).toEqual([
    `POST ${collection}`, `GET ${detail}`, `GET ${detail}?workflowNames=true`, `PATCH ${detail}`,
    `GET ${detail}?workflowNames=true`, `DELETE ${detail}`,
  ]);
});

it.each([
  ['create', 'Requested copy', providerDraft, undefined],
  ['update', 'Requested copy', providerDraft, undefined],
  ['update', '', { ...providerDraft, isTransactional: false }, 'Different copy'],
] as const)('reports an unconfirmed plaintext %s on a verified draft exactly once', async (operation, plainTextVersion, receipt, echoedPlaintext) => {
  const updating = operation === 'update';
  current = receipt;
  writeReply = () => Response.json({ ...receipt, content: { ...providerContent, plainTextVersion: echoedPlaintext } },
    { status: updating ? 200 : 201 });
  const result = await call(draftTool, {
    operation, ...(updating ? { emailId } : {}),
    draft: { ...(updating ? {} : emptyAudienceDraftFields), content: { ...(updating ? {} : providerContent), plainTextVersion } },
  });
  expect(endpoints()).toEqual(updating ? [`GET ${detail}?workflowNames=true`, `PATCH ${detail}`] : [`POST ${collection}`]);
  expect(mutations()[0].body).toMatchObject({ content: { ...providerContent, plainTextVersion } });
  expect(result).toMatchObject({ isError: true, result: {
    errorCode: 'SEND_OUTCOME_UNKNOWN', writeOutcome: 'unknown',
    currentStatus: expect.stringMatching(new RegExp(`draft ${emailId}.*plain text.*unconfirmed`, 'i')),
    suggestion: expect.stringMatching(/do not .*automatically/i),
  } });
});

it.each([
  ['transactional', { isTransactional: true }],
  ['malformed transactional flag', { isTransactional: null }],
  ['scheduled', { sendOnPublish: false, publishDate: '2099-12-01T10:00:00Z' }],
  ['malformed batch type', { type: undefined }],
  ['malformed identity', { id: 'invalid' }],
] as const)('refuses a %s legacy draft before any update or delete', async (_label, patch) => {
  current = { ...providerDraft, ...patch };
  expect(await call(draftTool, { operation: 'update', emailId, draft: { subject: 'Revised' } })).toMatchObject({
    isError: true, result: { writeOutcome: 'not_sent' },
  });
  expect(await call(draftTool, { operation: 'delete', emailId })).toMatchObject({
    isError: true, result: { writeOutcome: 'not_sent' },
  });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`, `GET ${detail}?workflowNames=true`]);
});

it('preserves existing design and subscription fields in a partial update', async () => {
  const oldContent = { ...content, html: '<p>Keep this.</p>', styleSettings: { backgroundColor: '#ffffff' } };
  const subscriptionDetails = { officeLocationId: '37', subscriptionId: '35' };
  current = { ...draft, content: oldContent, previewText: 'Existing preview', subscriptionDetails };
  const patch = { content: { plainTextVersion: 'Revised copy.' }, subscriptionDetails: { subscriptionId: '36' } };
  const expected = {
    content: { ...oldContent, ...patch.content },
    subscriptionDetails: { ...subscriptionDetails, ...patch.subscriptionDetails },
  };
  writeReply = () => Response.json({ ...current, ...expected });
  expect(await call(draftTool, { operation: 'update', emailId, draft: patch })).toMatchObject({
    isError: false, result: { emailId, operation: 'update', state: 'DRAFT' },
  });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`, `PATCH ${detail}`]);
  expect(mutations()[0].body).toEqual(expected);
});

it('uses a supplied widget map as the complete map and keeps other content fields', async () => {
  const widgets = { replacement: { body: { html: '<p>Edited.</p>' } } };
  const editedContent = { ...content, widgets };
  writeReply = () => Response.json({ ...draft, content: editedContent });
  expect(await call(draftTool, { operation: 'update', emailId, draft: { content: { widgets } } })).toMatchObject({ isError: false });
  expect(mutations()[0].body).toEqual({ content: editedContent });
});

it('sends only the supplied fields for an unrelated update when the immediate flag is omitted', async () => {
  const patch = { subject: 'Revised' };
  current.sendOnPublish = undefined;
  writeReply = () => Response.json({ ...current, ...patch });
  expect(await call(draftTool, { operation: 'update', emailId, draft: patch })).toMatchObject({ isError: false });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`, `PATCH ${detail}`]);
  expect(mutations()[0].body).toEqual(patch);
});

it.each([
  { field: 'content', invalid: undefined, patch: { content: { plainTextVersion: 'Revised' } } },
  { field: 'content', invalid: [], patch: { content: { plainTextVersion: 'Revised' } } },
  { field: 'subscriptionDetails', invalid: null, patch: { subscriptionDetails: { officeLocationId: '37' } } },
])('refuses to edit unverifiable $field', async ({ field, invalid, patch }) => {
  current[field] = invalid;
  expect(await call(draftTool, { operation: 'update', emailId, draft: patch })).toMatchObject({
    isError: true, result: { writeOutcome: 'not_sent', error: expect.stringContaining(field) },
  });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`]);
});

it('deletes only an ordinary unsent draft and requires a 204', async () => {
  expect(await call(draftTool, { operation: 'delete', emailId })).toMatchObject({
    isError: false, result: { emailId, deleted: true },
  });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`, `DELETE ${detail}`]);
  expect(mutations()[0].body).toBeUndefined();
});

it('preserves suppression and frequency settings when editing the audience', async () => {
  const audience = { lists: { include: ['8'], exclude: [] } };
  writeReply = () => Response.json({ ...draft, to: { ...draft.to, contactIlsLists: { include: [8] } } });
  expect(await call(draftTool, { operation: 'update', emailId, draft: { audience } })).toMatchObject({ isError: false });
  expect(mutations()[0].body).toEqual({ to: {
    suppressGraymail: true, limitSendFrequency: false,
    contactIlsLists: audience.lists,
  } });
});

it.each([
  { contactIds: { include: [9] } }, { contactIds: { exclude: [9] } },
  { contactLists: { exclude: [7] } }, { recipientEmails: [] },
])('refuses an audience update over unsupported targeting (%j)', async targeting => {
  current.to = { ...draft.to, ...targeting };
  const audience = { lists: { include: ['8'], exclude: [] } };
  expect(await call(draftTool, { operation: 'update', emailId, draft: { audience } })).toMatchObject({
    isError: true, result: { writeOutcome: 'not_sent', error: expect.stringContaining('Use HubSpot') },
  });
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`]);
});

it('treats a draft receipt with a different audience as unknown without repeating the update', async () => {
  const audience = { lists: { include: ['8'], exclude: [] } };
  writeReply = () => Response.json(draft);
  expect(await call(draftTool, { operation: 'update', emailId, draft: { audience } })).toMatchObject({
    isError: true, result: { writeOutcome: 'unknown' },
  });
  expect(mutations()).toHaveLength(1);
});

it('refuses scheduled drafts before update or delete', async () => {
  current = { ...draft, sendOnPublish: false, publishDate: '2099-12-01T10:00:00Z' };
  for (const args of [{ operation: 'update', draft: { subject: 'Revised' } }, { operation: 'delete' }]) {
    expect(await call(draftTool, { ...args, emailId })).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  }
  expect(endpoints()).toEqual([`GET ${detail}?workflowNames=true`, `GET ${detail}?workflowNames=true`]);
});

it('refuses update and delete on a sent draft, and refuses provider scheduling fields', async () => {
  current = { ...draft, state: 'PUBLISHED', isPublished: true };
  expect(await call(draftTool, { operation: 'delete', emailId })).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(await call(draftTool, { operation: 'update', emailId, draft: { subject: 'Revised' } })).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(await call(draftTool, { operation: 'create', draft: { ...draftFields, publishDate: draft.publishDate } })).toMatchObject({ isError: true, result: { writeOutcome: 'not_sent' } });
  expect(mutations()).toHaveLength(0);
});

it.each([
  ['create', draftFields, 'POST', collection, 201, {}],
  ['update', { subject: 'Revised' }, 'PATCH', detail, 200, { ...draft, id: '42' }],
  ['delete', undefined, 'DELETE', detail, 200, null],
] as const)('reports an uncertain %s once when HubSpot returns an unexpected receipt', async (operation, fields, method, path, status, receipt) => {
  writeReply = () => receipt === null ? new Response(null, { status }) : Response.json(receipt, { status });
  expect(await call(draftTool, {
    operation, ...(operation !== 'create' ? { emailId } : {}), ...(fields ? { draft: fields } : {}),
  })).toMatchObject({ isError: true, result: { writeOutcome: 'unknown' } });
  expect(mutations()).toHaveLength(1);
  expect(mutations()[0].endpoint).toBe(`${method} ${path}`);
});
