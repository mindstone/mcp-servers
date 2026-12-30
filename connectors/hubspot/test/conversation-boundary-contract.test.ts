import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HubSpotServer } from '../src/tools/server.js';

const accounts = vi.hoisted(() => ({
  getAccountHubId: vi.fn(),
  getAccounts: vi.fn(),
  getCurrentAccountEmail: vi.fn(),
  hasConfiguredAccountEmail: vi.fn(),
  loadToken: vi.fn(),
}));
vi.mock('../src/modules/accounts/manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/accounts/manager.js')>(),
  getAccountManager: () => accounts,
}));

const accountEmail = 'agent@example.com';
const otherAccountEmail = 'other@example.com';
const threadPath = '/conversations/v3/conversations/threads/42';
const messagesPath = `${threadPath}/messages`;
const notesPath = '/crm/v3/objects/notes';
const replyName = 'reply_to_hubspot_conversation';
const noteName = 'add_hubspot_conversation_note';
const changeName = 'change_hubspot_conversation_thread';
const actor = { actorId: 'V-17', deliveryIdentifier: { type: 'HS_EMAIL_ADDRESS', value: 'customer@example.com' } };
const reply = {
  threadId: '42', messageId: 'inbound-9', senderActorId: 'A-81',
  recipientActorId: actor.actorId, recipientEmail: actor.deliveryIdentifier.value,
  channelId: '1002', channelAccountId: '63', subject: 'Your order', text: 'Here is an update.',
};
const note = { threadId: '42', ticketId: '760', text: 'Review the account history.' };
const expectedRecipient = { ...actor, recipientField: 'TO' };
const receipt = {
  id: 'outbound-5', type: 'MESSAGE', conversationsThreadId: '42', direction: 'OUTGOING',
  channelId: '1002', channelAccountId: '63', senders: [{ actorId: 'A-81' }],
  recipients: [expectedRecipient], status: { statusType: 'SENT' },
};

let client: Client;
let server: Server;
let providerReads: Map<string, unknown>;
let writeResponse: Response;
let writes: Array<{ endpoint: string; body: unknown; redirect: RequestRedirect }>;

beforeEach(async () => {
  vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', accountEmail);
  accounts.getAccounts.mockResolvedValue([
    { email: otherAccountEmail, scopeTier: 'full' },
    { email: accountEmail, scopeTier: 'full' },
  ]);
  accounts.getAccountHubId.mockImplementation(async (key: string) => key === accountEmail ? 38 : undefined);
  accounts.getCurrentAccountEmail.mockResolvedValue(accountEmail);
  accounts.hasConfiguredAccountEmail.mockResolvedValue(true);
  accounts.loadToken.mockResolvedValue({ access_token: 'fixture-only', expires_at: Date.now() + 3_600_000 });
  providerReads = new Map<string, unknown>([
    [`${threadPath}?association=TICKET`, {
      id: '42', inboxId: '58', originalChannelId: '1002', originalChannelAccountId: '63',
      archived: false, status: 'OPEN', threadAssociations: { associatedTicketId: '760' },
    }],
    [`${messagesPath}/inbound-9`, { ...receipt, id: 'inbound-9', direction: 'INCOMING', senders: [actor] }],
    ['/oauth/v1/access-tokens/fixture-only', { hub_id: 38, user_id: 81 }],
    ['/conversations/v3/conversations/channel-accounts/63', { id: '63', channelId: '1002', inboxId: '58' }],
    ['/conversations/v3/conversations/inboxes/58', { id: '58', type: 'HELP_DESK' }],
  ]);
  writes = [];
  writeResponse = Response.json(receipt, { status: 201 });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    const endpoint = new URL(request.url);
    if (endpoint.origin !== 'https://api.hubapi.com') throw new Error('Unexpected provider origin');
    const path = endpoint.pathname + endpoint.search;
    if (request.method === 'GET') {
      return providerReads.has(path) ? Response.json(providerReads.get(path)) : Response.json({}, { status: 404 });
    }
    writes.push({ endpoint: `${request.method} ${path}`, body: await request.json(), redirect: request.redirect });
    return writeResponse.clone();
  });
  client = new Client({ name: 'hubspot-boundary-test', version: '1.0.0' });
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
  const content = result.content as Array<{ text: string }>;
  return { isError: result.isError === true, result: JSON.parse(content[0].text) };
}

it('confirms a matching outbound receipt from the pinned incoming email', async () => {
  expect(await call(replyName, reply)).toEqual({
    isError: false, result: { threadId: '42', messageId: 'outbound-5' },
  });
  expect(writes.map(write => write.endpoint)).toEqual([`POST ${messagesPath}`]);
});

it.each([
  ['wrong thread', { conversationsThreadId: '43' }],
  ['wrong channel account', { channelAccountId: '64' }],
  ['wrong recipient', { recipients: [{ ...expectedRecipient, deliveryIdentifier: { ...actor.deliveryIdentifier, value: 'different@example.com' } }] }],
  ['invalid receipt direction', { direction: { unexpected: 'OUTGOING' } }],
])('treats a 201 with %s as unknown after one POST', async (_label, patch) => {
  writeResponse = Response.json({ ...receipt, ...patch }, { status: 201 });
  const result = await call(replyName, reply);
  expect(writes.map(write => write.endpoint)).toEqual([`POST ${messagesPath}`]);
  expect(result).toMatchObject({ isError: true, result: { errorCode: 'SEND_OUTCOME_UNKNOWN', writeOutcome: 'unknown' } });
});

it('preserves verified Help Desk linkage and never falls back when a created note lacks an ID', async () => {
  writeResponse = Response.json({ properties: {} }, { status: 201 });
  expect(await call(noteName, note)).toMatchObject({
    isError: true, result: { errorCode: 'SEND_OUTCOME_UNKNOWN', writeOutcome: 'unknown' },
  });
  expect(writes).toEqual([{
    endpoint: `POST ${notesPath}`, redirect: 'error', body: {
      properties: { hs_note_body: note.text, hs_timestamp: expect.any(String) },
      associations: [{ to: { id: note.ticketId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 228 }] }],
    },
  }]);
});

it('uses the selected account tier for discovery and blocks valid cached write calls after it changes', async () => {
  const { tools } = await client.listTools();
  const replyTool = tools.find(tool => tool.name === replyName);
  expect(replyTool).toMatchObject({
    inputSchema: { additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  });
  expect([...replyTool?.inputSchema.required ?? []].sort()).toEqual(Object.keys(reply).sort());
  expect(tools.find(tool => tool.name === noteName)?.inputSchema.properties).toEqual({
    threadId: expect.any(Object), ticketId: expect.any(Object), text: expect.any(Object), fileIds: expect.any(Object),
  });

  accounts.getAccounts.mockResolvedValue([
    { email: otherAccountEmail, scopeTier: 'full' },
    { email: accountEmail, scopeTier: 'readonly' },
  ]);
  const readonlyTools = (await client.listTools()).tools.map(tool => tool.name);
  expect(readonlyTools).toContain('list_hubspot_ticket_threads');
  for (const [name, args] of [[replyName, reply], [noteName, note], [changeName, { threadId: '42', operation: 'close' }]] as const) {
    expect(readonlyTools).not.toContain(name);
    expect(await call(name, args)).toMatchObject({ isError: true, result: { errorCode: 'TOOL_NOT_AVAILABLE' } });
  }
  expect(writes).toEqual([]);
});
