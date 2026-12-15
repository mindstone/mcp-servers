import { afterEach, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { createTempConfig, type TempConfigResult } from '@mindstone/mcp-test-harness';
import { mswServer } from './helpers/setup.js';
import { MOCK_ACCESS_TOKEN, MOCK_INSTANCE_URL } from './helpers/salesforce-mock-api.js';
import { createTestClient, type McpTestClient } from './helpers/mcp-test-client.js';
import { normalizeSoql } from '../src/tools/query.js';

// Salesforce returns a query in batches of up to 2,000 records and hands back
// nextRecordsUrl when more are left. The connector uses that as its only cap:
// no LIMIT of its own on a raw query, and a way to fetch the next batch.

const LOCATOR = '01gXX0000000001AAA-2000';
const NEXT_RECORDS_PATH = `/services/data/v59.0/query/${LOCATOR}`;
const ENDS_WITH_LOCATOR = new RegExp(`/query/${LOCATOR}$`);

describe('Salesforce query paging', () => {
  let client: McpTestClient | undefined;
  let config: TempConfigResult | undefined;
  const requests: URL[] = [];

  async function connect() {
    config = createTempConfig({
      accounts: [{ id: 'test-user', username: 'test@example.com', connected_at: new Date().toISOString() }],
      credentials: [{ filename: 'test-user.token.json', data: {
        access_token: MOCK_ACCESS_TOKEN, instance_url: MOCK_INSTANCE_URL,
        expires_at: Date.now() + 3600_000, username: 'test@example.com',
      } }],
    });
    client = await createTestClient({ env: {
      SALESFORCE_CLIENT_ID: 'mcp-test-client-id', SALESFORCE_CLIENT_SECRET: 'mcp-test-client-secret',
      SALESFORCE_CONFIG_DIR: config.configPath, MCP_HOST_BRIDGE_STATE: '',
    } });
    return client;
  }

  function serveQueries(body: Record<string, unknown>) {
    mswServer.use(
      http.get('*/services/data/*/query*', ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json(body);
      }),
      http.get('*/services/data/*/search*', ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json({ searchRecords: [] });
      }),
    );
  }

  afterEach(async () => {
    await client?.close();
    config?.cleanup();
    requests.length = 0;
  });

  it('sends a raw query without adding a LIMIT of its own', async () => {
    serveQueries({ totalSize: 0, done: true, records: [] });
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id FROM Account' });
    expect(result.json.ok).toBe(true);
    expect(requests.map((u) => u.searchParams.get('q'))).toEqual(['SELECT Id FROM Account']);
  });

  it("keeps the caller's own LIMIT, however large", async () => {
    serveQueries({ totalSize: 0, done: true, records: [] });
    await (await connect()).callTool('salesforce_query', { query: 'SELECT Id FROM Account LIMIT 5000 OFFSET 10' });
    expect(requests.map((u) => u.searchParams.get('q'))).toEqual(['SELECT Id FROM Account LIMIT 5000 OFFSET 10']);
  });

  it('returns nextRecordsUrl when Salesforce has more records', async () => {
    serveQueries({ totalSize: 4500, done: false, nextRecordsUrl: NEXT_RECORDS_PATH, records: [{ Id: '001000000000001' }] });
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id FROM Account' });
    expect(result.json).toMatchObject({ ok: true, totalSize: 4500, done: false });
    expect(result.json.nextRecordsUrl).toMatch(ENDS_WITH_LOCATOR);
  });

  it.each([
    `${MOCK_INSTANCE_URL}${NEXT_RECORDS_PATH}`,
    NEXT_RECORDS_PATH,
    LOCATOR,
    // Only the locator is used, so a URL naming another host still reaches the connected org.
    `https://elsewhere.example${NEXT_RECORDS_PATH}`,
  ])('fetches the next batch from next_records_url %s on the connected org', async (nextRecordsUrl) => {
    serveQueries({ totalSize: 4500, done: true, records: [{ Id: '001000000000002' }] });
    const result = await (await connect()).callTool('salesforce_query', { next_records_url: nextRecordsUrl });
    expect(result.json).toMatchObject({ ok: true, done: true, records: [{ Id: '001000000000002' }] });
    expect(requests).toHaveLength(1);
    expect(requests[0].origin).toBe(new URL(MOCK_INSTANCE_URL).origin);
    expect(requests[0].pathname).toMatch(ENDS_WITH_LOCATOR);
    expect(requests[0].searchParams.get('q')).toBeNull();
  });

  it.each([
    `http://elsewhere.example${NEXT_RECORDS_PATH}`,
    '/services/data/v59.0/sobjects/Account',
    '../sobjects/Account',
    '01gXX0000000001AAA',
  ])('refuses a next_records_url that is not a query locator: %s', async (nextRecordsUrl) => {
    serveQueries({ totalSize: 0, done: true, records: [] });
    const result = await (await connect()).callTool('salesforce_query', { next_records_url: nextRecordsUrl });
    expect(result.json.code).toBe('INVALID_NEXT_RECORDS_URL');
    expect(requests).toEqual([]);
  });

  it('get_records accepts a limit up to the 2,000-record batch', async () => {
    serveQueries({ totalSize: 0, done: true, records: [] });
    const result = await (await connect()).callTool('salesforce_get_records', { object_name: 'Account', limit: 2000 });
    expect(result.json.ok).toBe(true);
    expect(requests.map((u) => u.searchParams.get('q'))).toEqual(['SELECT Id FROM Account LIMIT 2000']);
  });

  it('get_accounts accepts a limit up to 2,000 and passes nextRecordsUrl on', async () => {
    serveQueries({ totalSize: 2000, done: false, nextRecordsUrl: NEXT_RECORDS_PATH, records: [{ Id: '001000000000001' }] });
    const result = await (await connect()).callTool('salesforce_get_accounts', { limit: 2000 });
    expect(result.json).toMatchObject({ ok: true, done: false });
    expect(result.json.nextRecordsUrl).toMatch(ENDS_WITH_LOCATOR);
    expect(requests[0].searchParams.get('q')).toContain('LIMIT 2000');
  });

  it('search asks for at most the 2,000 results SOSL allows', async () => {
    serveQueries({ totalSize: 0, done: true, records: [] });
    const result = await (await connect()).callTool('salesforce_search', { search_term: 'Acme', limit: 2000 });
    expect(result.json.ok).toBe(true);
    expect(requests[0].searchParams.get('q')).toMatch(/ LIMIT 2000$/);
  });

  function serveSearchHits(count: number) {
    mswServer.use(
      http.get('*/services/data/*/search*', ({ request }) => {
        requests.push(new URL(request.url));
        const searchRecords = Array.from({ length: count }, (_, i) => ({
          attributes: { type: 'Account', url: `/services/data/v59.0/sobjects/Account/001XX0000000${String(i).padStart(4, '0')}AAA` },
          Id: `001XX0000000${String(i).padStart(4, '0')}AAA`,
          Name: `Acme ${i}`,
        }));
        return HttpResponse.json({ searchRecords });
      }),
    );
  }

  it('search flags a full 2,000-result answer as possibly truncated', async () => {
    serveSearchHits(2000);
    const result = await (await connect()).callTool('salesforce_search', { search_term: 'Acme', limit: 2000 });
    expect(result.json.ok).toBe(true);
    expect(result.json.truncated).toBe(true);
    expect(result.json.count ?? (result.json.records as unknown[]).length).toBe(2000);
  });

  it('search does not flag 1,999 results under a limit of 2,000 as truncated', async () => {
    serveSearchHits(1999);
    const result = await (await connect()).callTool('salesforce_search', { search_term: 'Acme', limit: 2000 });
    expect(result.json.ok).toBe(true);
    expect(result.json.truncated).toBe(false);
  });
});

// Two shapes Salesforce itself bounds, so the connector applies its rule rather
// than send a query Salesforce would refuse.
describe('normalizeSoql — limits Salesforce sets itself', () => {
  it.each([
    ['SELECT FIELDS(ALL) FROM Account', 'SELECT FIELDS(ALL) FROM Account LIMIT 200'],
    ['SELECT FIELDS(CUSTOM) FROM Account LIMIT 500', 'SELECT FIELDS(CUSTOM) FROM Account LIMIT 200'],
    ['SELECT fields(all) FROM Account LIMIT 50', 'SELECT fields(all) FROM Account LIMIT 50'],
    ['SELECT FIELDS(ALL) FROM Account OFFSET 400', 'SELECT FIELDS(ALL) FROM Account LIMIT 200 OFFSET 400'],
  ])('FIELDS(ALL|CUSTOM) gets LIMIT at most 200: %s', (input, expected) => {
    expect(normalizeSoql(input)).toBe(expected);
  });

  it('leaves FIELDS(STANDARD) and a FIELDS(ALL) subquery alone', () => {
    expect(normalizeSoql('SELECT FIELDS(STANDARD) FROM Account')).toBe('SELECT FIELDS(STANDARD) FROM Account');
    expect(normalizeSoql('SELECT Id, (SELECT FIELDS(ALL) FROM Contacts LIMIT 5) FROM Account'))
      .toBe('SELECT Id, (SELECT FIELDS(ALL) FROM Contacts LIMIT 5) FROM Account');
  });

  it('gives a GROUP BY query one batch of 2,000 rows, because Salesforce cannot page it', () => {
    expect(normalizeSoql('SELECT Industry, COUNT(Id) FROM Account GROUP BY Industry'))
      .toBe('SELECT Industry, COUNT(Id) FROM Account GROUP BY Industry LIMIT 2000');
    expect(normalizeSoql('SELECT Industry, COUNT(Id) FROM Account GROUP BY Industry LIMIT 10'))
      .toBe('SELECT Industry, COUNT(Id) FROM Account GROUP BY Industry LIMIT 10');
    expect(normalizeSoql('SELECT Industry FROM Account GROUP BY Industry OFFSET 5'))
      .toBe('SELECT Industry FROM Account GROUP BY Industry LIMIT 2000 OFFSET 5');
  });
});
