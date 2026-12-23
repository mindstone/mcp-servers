/** All 13 record searches: read to the last page, honest about missing properties, and no argument dropped. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createMcpTestClientWithMockApi,
  resolveServerScript,
  type McpTestClient,
  type MockApiServer,
  type MockRequest,
} from './fixtures/mcp-test-harness.js';

/** Tool, object type, and the arguments the tool needs besides the shared ones. */
const SEARCHES: Array<[tool: string, objectType: string, extra?: Record<string, string>]> = [
  ...['contacts', 'companies', 'deals', 'tickets', 'leads', 'tasks', 'notes', 'products', 'line_items', 'calls', 'meetings', 'emails']
    .map((type): [string, string] => [`search_hubspot_${type}`, type]),
  ['search_hubspot_object', 'p_widgets', { objectType: 'p_widgets' }],
];
const NO_TEXT_SEARCH = ['calls', 'meetings', 'emails'];
const FILTERS = [{ propertyName: 'kind', operator: 'EQ', value: 'new' }];

type Answer = {
  results: Array<{ id: string }>;
  paging?: { next?: { after?: string } };
  propertiesComplete: boolean;
  propertyValidation?: { unknownProperties?: string[] };
  notes?: string[];
};

describe('HubSpot MCP - record searches', () => {
  let client: McpTestClient;
  let mockApi: MockApiServer;
  let configDir: string;
  let schemaStatus = 200;

  const searches = () => mockApi.requestLog.filter(({ method }) => method === 'POST');

  beforeAll(async () => {
    configDir = mkdtempSync(join(tmpdir(), 'hubspot-searches-test-'));
    mkdirSync(join(configDir, 'credentials'), { recursive: true });
    writeFileSync(join(configDir, 'accounts.json'), JSON.stringify({ accounts: [{ email: 'test@example.com', hubId: 12345678 }] }));
    writeFileSync(join(configDir, 'credentials', 'test-example-com.token.json'), JSON.stringify({
      access_token: 'fake-access-token-for-testing', refresh_token: 'fake-refresh-token',
      expires_at: Date.now() + 86400000 * 365, hub_id: 12345678, user: 'test@example.com',
    }));
    ({ client, mockApi } = await createMcpTestClientWithMockApi({
      name: 'hubspot-searches',
      serverScript: resolveServerScript('hubspot'),
      interceptDomains: ['api.hubapi.com'],
      routes: [
        ...[...SEARCHES.map(([, type]) => type), 'p_unchecked', 'email', '0-49'].flatMap((type) => [
          {
            method: 'POST' as const,
            path: `/crm/v3/objects/${type}/search`,
            handler: (req: MockRequest) => (req.body as { after?: string }).after === 'two'
              ? { body: { total: 2, results: [{ id: '2', properties: { kind: 'new' } }] } }
              : { body: { total: 2, results: [{ id: '1', properties: { kind: 'new' } }], paging: { next: { after: 'two' } } } },
          },
          {
            method: 'GET' as const,
            path: `/crm/v3/properties/${type}`,
            handler: () => schemaStatus === 200
              ? { body: { results: ['kind', 'hs_email_text'].map((name) => ({ name, label: name, type: 'string', fieldType: 'text' })) } }
              : { status: schemaStatus, body: { status: 'error', message: 'not allowed' } },
          },
        ]),
        {
          method: 'GET' as const,
          path: '/oauth/v1/access-tokens/fake-access-token-for-testing',
          handler: () => ({ body: { hub_id: 12345678, user: 'test@example.com', scopes: ['oauth'] } }),
        },
      ],
      env: {
        HUBSPOT_CONFIG_DIR: configDir, HUBSPOT_CLIENT_ID: 'fake-client-id', HUBSPOT_CLIENT_SECRET: 'fake-client-secret',
        HUBSPOT_ACCOUNT_EMAIL: 'test@example.com',
      },
      connectTimeout: 15_000,
    }));
  });
  beforeEach(() => mockApi.clearLog());
  afterAll(async () => {
    await client?.close();
    await mockApi?.close();
    if (configDir) rmSync(configDir, { recursive: true, force: true });
  });

  it('states how every one is read to its last page', async () => {
    const paged = (await client.listTools()).filter(({ inputSchema: { properties = {} } }) => 'filters' in properties && 'after' in properties);
    expect(paged.map(({ name }) => name).sort()).toEqual(SEARCHES.map(([tool]) => tool).sort());
    for (const { name, _meta, inputSchema: { properties = {} } } of paged) {
      expect(_meta?.['answers/complete'], name).toEqual({
        version: 1,
        answersQuestion: { field: '/propertiesComplete', is: true },
        list: { rows: '/results', next: { field: '/paging/next/after', argument: 'after', lastPage: 'absent' } },
      });
      expect('query' in properties, name).toBe(!NO_TEXT_SEARCH.some((type) => name.endsWith(type)));
    }
  });

  it.each(SEARCHES)('%s keeps its filters, properties and cursor on every page', async (tool, objectType, extra) => {
    const args = { ...extra, filters: FILTERS, properties: ['kind'], limit: 1 };
    const first = await client.callToolJson<Answer>(tool, args);
    const last = await client.callToolJson<Answer>(tool, { ...args, after: first.paging?.next?.after });

    expect([...first.results, ...last.results].map(({ id }) => id)).toEqual(['1', '2']);
    expect(first.paging?.next?.after).toBe('two');
    expect(last.paging).toBeUndefined();
    const sent = { filterGroups: [{ filters: FILTERS }], properties: ['kind'], limit: 1 };
    expect(searches().map(({ pathname, body }) => [pathname, body])).toEqual([
      [`/crm/v3/objects/${objectType}/search`, sent],
      [`/crm/v3/objects/${objectType}/search`, { ...sent, after: 'two' }],
    ]);
    expect([first.propertiesComplete, last.propertiesComplete]).toEqual([true, true]);
  });

  it.each(SEARCHES)('%s says when a requested property is missing from its answer', async (tool, _type, extra) => {
    const answer = await client.callToolJson<Answer>(tool, { ...extra, properties: ['kind', 'knid'] });
    expect(answer.propertyValidation?.unknownProperties).toEqual(['knid']);
    expect(answer.propertiesComplete).toBe(false);
  });

  it('says so when the property names cannot be checked', async () => {
    schemaStatus = 403;
    try {
      // Asks for a type no other test has cached.
      const answer = await client.callToolJson<Answer>('search_hubspot_object', { objectType: 'p_unchecked', properties: ['kind'] });
      expect(answer.propertiesComplete).toBe(false);
    } finally {
      schemaStatus = 200;
    }
  });

  const EMAIL_SEARCHES: Array<[string, Record<string, string>]> = [
    ['search_hubspot_emails', {}],
    ...['emails', 'email', '0-49'].map((objectType): [string, Record<string, string>] => ['search_hubspot_object', { objectType }]),
  ];
  describe.each(EMAIL_SEARCHES)('without the scope for email bodies, %s %o', (tool, extra) => {
    it.each([
      ['a body', { properties: ['kind', 'hs_email_text'] }, false],
      ['no property', {}, false],
      ['other properties only', { properties: ['kind'] }, true],
    ])('has propertiesComplete right when asked for %s', async (_name, args, complete) => {
      const answer = await client.callToolJson<Answer>(tool, { ...extra, ...args });
      expect(answer.notes).toHaveLength(1);
      expect(answer.propertyValidation).toBeUndefined();
      expect(answer.propertiesComplete).toBe(complete);
    });
  });

  it.each(SEARCHES.filter(([, type]) => type !== 'emails'))('%s says nothing about email bodies', async (tool, _type, extra) => {
    expect((await client.callToolJson<Answer>(tool, { ...extra })).notes).toBeUndefined();
  });

  it.each(SEARCHES)('%s takes null and a blank query as not given', async (tool, _type, extra) => {
    await client.callToolJson(tool, { ...extra, query: null, filters: null, properties: null, limit: null, after: null });
    await client.callToolJson(tool, { ...extra, query: '  ', filters: FILTERS });
    expect(searches().map(({ body }) => body)).toEqual([{ limit: 10 }, { limit: 10, filterGroups: [{ filters: FILTERS }] }]);
  });

  it.each(SEARCHES)('%s refuses an argument it does not know, before it searches', async (tool, _type, extra) => {
    const result = await client.callToolRaw(tool, { ...extra, filterGroups: [{ filters: FILTERS }] });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('INVALID_ARGUMENTS');
    expect(JSON.stringify(result.content)).toContain('filterGroups');
    expect(/Use only .*query/.test(JSON.stringify(result.content))).toBe(!NO_TEXT_SEARCH.some((type) => tool.endsWith(type)));
    expect(mockApi.requestLog).toEqual([]);
  });

  it.each([
    ['filters that are not a list', { filters: { propertyName: 'kind', operator: 'EQ', value: 'new' } }, 'filters'],
    ['a filter with a wrong field', { filters: [{ property: 'kind', operator: 'EQ', value: 'new' }] }, 'filters.0.property'],
    ['a filter without a value', { filters: [{ propertyName: 'kind', operator: 'EQ' }] }, 'filters.0'],
    ['a limit of 0', { limit: 0 }, 'limit'],
    ['a query that is not text', { query: 5 }, 'query'],
    ['properties that are not a list', { properties: 'kind' }, 'properties'],
    ['an empty cursor', { after: '' }, 'after'],
  ])('refuses %s on each kind of search', async (_name, args, named) => {
    for (const [tool, , extra] of [SEARCHES[2], SEARCHES[9], SEARCHES[12]]) {
      const result = await client.callToolRaw(tool, { ...extra, ...args });
      expect(result.isError, tool).toBe(true);
      expect(JSON.stringify(result.content), tool).toContain(`${named}:`);
    }
    expect(mockApi.requestLog).toEqual([]);
  });

  it('still takes a filter that needs no value, a list of values and a range', async () => {
    const filters = [
      { propertyName: 'kind', operator: 'HAS_PROPERTY' },
      { propertyName: 'kind', operator: 'IN', values: ['new', 'old'] },
      { propertyName: 'amount', operator: 'BETWEEN', value: '1', highValue: '9' },
    ];
    await client.callToolJson('search_hubspot_deals', { filters });
    expect(searches()[0].body).toEqual({ limit: 10, filterGroups: [{ filters }] });
  });

  it.each([['tasks', 2], ['line_items', 1]])('searches %s by text', async (type, fields) => {
    await client.callToolJson(`search_hubspot_${type}`, { query: 'rollout' });
    expect((searches()[0].body as { filterGroups: unknown[] }).filterGroups).toHaveLength(fields);
  });

  it.each(NO_TEXT_SEARCH)('refuses a text query on %s and names the search that takes one', async (type) => {
    const result = await client.callToolRaw(`search_hubspot_${type}`, { query: 'rollout' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('QUERY_NOT_SUPPORTED');
    expect(JSON.stringify(result.content)).toContain('search_hubspot_object');
    expect(mockApi.requestLog).toEqual([]);

    await client.callToolJson('search_hubspot_object', { objectType: type, query: 'rollout' });
    expect(searches()[0].body).toEqual({ limit: 10, query: 'rollout' });
  });
});
