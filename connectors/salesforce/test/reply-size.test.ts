import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { createTempConfig, type TempConfigResult } from '@mindstone/mcp-test-harness';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { mswServer } from './helpers/setup.js';
import { MOCK_ACCESS_TOKEN, MOCK_INSTANCE_URL } from './helpers/salesforce-mock-api.js';
import { createTestClient, type McpTestClient } from './helpers/mcp-test-client.js';
import { MCP_MESSAGE_MAX_BYTES } from '../src/utils.js';

// A reply travels back to the host as one MCP message, and the MCP SDK's stdio
// transport drops any message over 10 MiB, so a batch of 2,000 wide records
// would be lost whole. The connector asks Salesforce for a smaller batch
// (Sforce-Query-Options: batchSize, 200 to 2,000) until the reply fits, and
// Salesforce's own nextRecordsUrl keeps every other record reachable.

const LOCATOR = '01gXX0000000001AAA-2000';
const NEXT_RECORDS_PATH = `/services/data/v59.0/query/${LOCATOR}`;
const TOTAL = 5000;

/** The bytes a tool's text reply takes inside its JSON-RPC message. */
function wireBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

function wideRecords(count: number, start: number, fieldBytes: number) {
  return Array.from({ length: count }, (_, i) => ({
    attributes: { type: 'Account', url: `/services/data/v59.0/sobjects/Account/001${String(start + i).padStart(12, '0')}` },
    Id: `001${String(start + i).padStart(12, '0')}`,
    Name: `Account ${start + i}`,
    Description: 'd'.repeat(fieldBytes),
  }));
}

describe('Salesforce replies that would not fit in one MCP message', () => {
  let client: McpTestClient | undefined;
  let config: TempConfigResult | undefined;
  const requests: Array<{ url: URL; options: string | null }> = [];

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

  /**
   * A Salesforce that sends 2,000 records a batch unless asked for fewer with
   * the batchSize query option (or, with `honourBatchSize: false`, always 2,000).
   * With `continuation: false` it sends no nextRecordsUrl, as for an OFFSET or
   * GROUP BY query, whose results Salesforce cannot page. `firstBatch` is the
   * batch it sends when not asked for a size, so a test of very wide records
   * need not build 2,000 of them.
   */
  function serveWideQueries(
    fieldBytes: number,
    { honourBatchSize = true, continuation = true, firstBatch = 2000 } = {},
  ) {
    mswServer.use(
      http.get('*/services/data/*/query*', ({ request }) => {
        const url = new URL(request.url);
        const options = request.headers.get('sforce-query-options');
        requests.push({ url, options });
        const asked = Number(/batchSize=(\d+)/.exec(options ?? '')?.[1] ?? firstBatch);
        const size = honourBatchSize ? asked : 2000;
        const start = url.pathname.endsWith(LOCATOR) ? 2000 : 0;
        return HttpResponse.json({
          totalSize: TOTAL,
          ...(continuation
            ? { done: false, nextRecordsUrl: `/services/data/v59.0/query/01gXX0000000001AAA-${start + size}` }
            : { done: true }),
          records: wideRecords(size, start, fieldBytes),
        });
      }),
    );
  }

  afterEach(async () => {
    await client?.close();
    config?.cleanup();
    requests.length = 0;
  });

  it('uses the MCP SDK stdio message limit', () => {
    expect(MCP_MESSAGE_MAX_BYTES).toBe(STDIO_DEFAULT_MAX_BUFFER_SIZE);
  });

  it('asks for a smaller batch when 2,000 records would not fit, and hands back nextRecordsUrl', async () => {
    serveWideQueries(8000);
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id, Name, Description FROM Account' });
    expect(result.isError).not.toBe(true);
    expect(wireBytes(result.text)).toBeLessThanOrEqual(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    const json = result.json as { ok: boolean; records: unknown[]; totalSize: number; done: boolean; nextRecordsUrl?: string };
    expect(json).toMatchObject({ ok: true, totalSize: TOTAL, done: false });
    expect(json.records.length).toBeGreaterThanOrEqual(200);
    expect(json.records.length).toBeLessThan(2000);
    expect(json.nextRecordsUrl).toMatch(new RegExp(`-${json.records.length}$`));
    expect(requests).toHaveLength(2);
    expect(requests[0].options).toBeNull();
    const batchSize = Number(/^batchSize=(\d+)$/.exec(requests[1].options ?? '')?.[1]);
    expect(batchSize).toBe(json.records.length);
    expect(requests[1].url.searchParams.get('q')).toBe('SELECT Id, Name, Description FROM Account');
  });

  it('does the same for the next batch of a query', async () => {
    serveWideQueries(8000);
    const result = await (await connect()).callTool('salesforce_query', { next_records_url: NEXT_RECORDS_PATH });
    expect(result.isError).not.toBe(true);
    expect(wireBytes(result.text)).toBeLessThanOrEqual(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    const json = result.json as { records: unknown[]; nextRecordsUrl?: string };
    expect(json.records.length).toBeLessThan(2000);
    expect(json.nextRecordsUrl).toMatch(new RegExp(`-${2000 + json.records.length}$`));
    expect(requests.every((r) => r.url.pathname.endsWith(`/query/${LOCATOR}`))).toBe(true);
    expect(requests[1].options).toMatch(/^batchSize=\d+$/);
  });

  it('does the same for a list tool', async () => {
    serveWideQueries(8000);
    const result = await (await connect()).callTool('salesforce_get_accounts', { limit: 2000 });
    expect(result.isError).not.toBe(true);
    expect(wireBytes(result.text)).toBeLessThanOrEqual(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    const json = result.json as { ok: boolean; records: unknown[]; nextRecordsUrl?: string };
    expect(json.ok).toBe(true);
    expect(json.records.length).toBeLessThan(2000);
    expect(json.nextRecordsUrl).toBeDefined();
  });

  it('leaves a reply that fits alone, with no batchSize asked for', async () => {
    serveWideQueries(100);
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id, Name, Description FROM Account' });
    expect((result.json as { records: unknown[] }).records).toHaveLength(2000);
    expect(requests).toHaveLength(1);
    expect(requests[0].options).toBeNull();
  });

  it('says what to change when even 200 records would not fit', async () => {
    // 300 records of 60 KB pass the limit as 2,000 would, in a seventh of the memory.
    serveWideQueries(60_000, { firstBatch: 300 });
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id, Name, Description FROM Account' });
    expect(result.isError).toBe(true);
    const json = result.json as { ok: boolean; code: string; resolution: string };
    expect(json).toMatchObject({ ok: false, code: 'REPLY_TOO_LARGE' });
    expect(json.resolution).toMatch(/fewer fields/);
    expect(requests.at(-1)?.options).toBe('batchSize=200');
  });

  it('stops and says so when Salesforce does not send a smaller batch', async () => {
    serveWideQueries(8000, { honourBatchSize: false });
    const result = await (await connect()).callTool('salesforce_query', { query: 'SELECT Id, Name, Description FROM Account' });
    expect(result.isError).toBe(true);
    expect((result.json as { code: string }).code).toBe('REPLY_TOO_LARGE');
    expect(requests).toHaveLength(2);
  });

  it('says what to change, rather than leave records unreachable, when Salesforce cannot page the query', async () => {
    serveWideQueries(8000, { continuation: false });
    const result = await (await connect()).callTool('salesforce_query', {
      query: 'SELECT Id, Name, Description FROM Account ORDER BY Id LIMIT 2000 OFFSET 2000',
    });
    expect(result.isError).toBe(true);
    const json = result.json as { code: string; resolution: string };
    expect(json.code).toBe('REPLY_TOO_LARGE');
    expect(json.resolution).toMatch(/fewer records/);
    expect(requests).toHaveLength(2);
  });

  it('refuses an error reply too large to send, rather than have it dropped', async () => {
    mswServer.use(
      http.get('*/services/data/*/query*', () =>
        HttpResponse.json([{ errorCode: 'INVALID_FIELD', message: `No such column '${'x'.repeat(11 * 1024 * 1024)}' on entity 'Account'.` }], { status: 400 }),
      ),
    );
    const connection = await connect();
    // Capture the expected vendor error so the runner doesn't get an 11 MiB log line.
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await connection.callTool('salesforce_query', { query: 'SELECT Id FROM Account' });
      expect(result.isError).toBe(true);
      expect(wireBytes(result.text)).toBeLessThan(10_000);
      expect((result.json as { code: string }).code).toBe('REPLY_TOO_LARGE');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses an argument error too large to send, though the MCP SDK writes it before any tool code runs', async () => {
    // The SDK quotes each invalid argument back in its validation error, so a
    // request well under the limit can get a reply over it.
    const objects = Array.from({ length: 90_000 }, () => 'NotAnObject');
    const result = await (await connect()).callTool('salesforce_search', { search_term: 'acme', objects });
    expect(result.isError).toBe(true);
    expect(wireBytes(result.text)).toBeLessThan(10_000);
    const json = result.json as { code: string; error: string; resolution: string };
    expect(json.code).toBe('REPLY_TOO_LARGE');
    expect(json.error).toMatch(/^The reply would take [\d,]+ bytes, and one MCP message has room for [\d,]+$/);
    expect(json.resolution).toMatch(/check them and send fewer or shorter ones/);
  });

  it('refuses any other reply too large to send, rather than have it dropped', async () => {
    mswServer.use(
      http.get('*/services/data/*/search*', () =>
        HttpResponse.json({ searchRecords: wideRecords(2000, 0, 8000) }),
      ),
    );
    const result = await (await connect()).callTool('salesforce_search', { search_term: 'acme', limit: 2000 });
    expect(result.isError).toBe(true);
    expect(wireBytes(result.text)).toBeLessThan(10_000);
    expect((result.json as { code: string }).code).toBe('REPLY_TOO_LARGE');
  });
});
