import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { expect, it, vi } from 'vitest';
import { HubSpotServer } from '../src/tools/server.js';

const account = 'publisher@example.com';
vi.mock('../src/modules/accounts/manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/accounts/manager.js')>(),
  getAccountManager: () => ({
    getAccounts: async () => [{ email: account, scopeTier: 'full' }],
    getCurrentAccountEmail: async () => account,
    hasConfiguredAccountEmail: async () => true,
    loadToken: async () => ({ access_token: 'fixture-only', expires_at: Date.now() + 3_600_000 }),
  }),
}));

it('preserves the unknown publish outcome when the status read loses access', async () => {
  const draft = {
    id: '42', type: 'BATCH_EMAIL', state: 'DRAFT', isAb: false, isPublished: false,
    isTransactional: false, sendOnPublish: true, workflowNames: [],
    subject: 'May newsletter', updatedAt: '2026-05-01T09:00:00Z',
    from: { fromName: 'Acme', replyTo: 'newsletter@example.com' },
    content: { plainTextVersion: 'May news' },
    to: { contactIlsLists: { include: ['5'] } },
  };
  const detail = '/marketing/v3/emails/42';
  const publish = '/marketing/emails/2026-09/42/publish';
  const providerDiagnostic = 'Provider response includes private fixture data.';
  const requests: string[] = [];
  let publishAttempted = false;
  vi.stubEnv('HUBSPOT_ACCOUNT_EMAIL', account);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const target = new URL(url);
    expect(target.origin).toBe('https://api.hubapi.com');
    requests.push(`${init.method} ${target.pathname}${target.search}`);
    if (init.method === 'POST' && target.pathname === publish) {
      publishAttempted = true;
      throw new TypeError('Connection lost after dispatch');
    }
    if (init.method === 'GET' && target.pathname === detail) {
      return publishAttempted
        ? Response.json({ message: providerDiagnostic }, { status: 401 })
        : Response.json(draft);
    }
    throw new Error('Unexpected request in the marketing publish fixture');
  });

  const client = new Client({ name: 'hubspot-marketing-recovery-test', version: '1.0.0' });
  const server = (new HubSpotServer() as unknown as { server: Server }).server;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const read = await client.callTool({ name: 'get_hubspot_marketing_email', arguments: { emailId: draft.id } });
    expect(read.isError).not.toBe(true);
    const { contentDigest } = JSON.parse((read.content as { text: string }[])[0].text);
    const result = await client.callTool({ name: 'send_hubspot_marketing_email', arguments: {
      emailId: draft.id, subject: draft.subject, from: draft.from, updatedAt: draft.updatedAt,
      contentDigest, lists: { include: ['5'], exclude: [] },
    } });
    const responseText = (result.content as { text: string }[])[0].text;
    expect(result.isError).toBe(true);
    expect(JSON.parse(responseText)).toMatchObject({
      errorCode: 'SEND_OUTCOME_UNKNOWN', writeOutcome: 'unknown',
      currentStatus: 'Could not verify the current email status.',
      suggestion: expect.stringMatching(/do not repeat/i),
    });
    expect(JSON.parse(responseText)).not.toHaveProperty('status', 'auth_required');
    expect(responseText).not.toContain(providerDiagnostic);
    expect(requests).toEqual([`GET ${detail}`, `GET ${detail}?workflowNames=true`, `POST ${publish}`, `GET ${detail}`]);
  } finally {
    await Promise.all([client.close(), server.close()]);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
