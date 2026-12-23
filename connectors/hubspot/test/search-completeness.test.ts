/** All 13 record searches: read to the last page, honest about missing properties, and no argument dropped. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
  createMcpTestClientWithMockApi,
  resolveServerScript,
  type McpTestClient,
  type MockApiServer,
  type MockRequest,
} from './fixtures/mcp-test-harness.js';
import { MAX_SEARCH_LIST_ENTRIES } from '../src/tools/input-limits.js';
import { readSearchArguments } from '../src/tools/search-arguments.js';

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

  it.each(SEARCHES)('%s takes null, a blank query and a blank after as not given', async (tool, _type, extra) => {
    await client.callToolJson(tool, { ...extra, query: null, filters: null, properties: null, limit: null, after: null });
    await client.callToolJson(tool, { ...extra, query: '  ', after: '', filters: FILTERS });
    await client.callToolJson(tool, { ...extra, after: ' ' });
    expect(searches().map(({ body }) => body)).toEqual([{ limit: 10 }, { limit: 10, filterGroups: [{ filters: FILTERS }] }, { limit: 10 }]);
  });

  it.each(SEARCHES)('%s refuses an argument it does not know, before it searches', async (tool, _type, extra) => {
    const result = await client.callToolRaw(tool, { ...extra, filterGroups: [{ filters: FILTERS }] });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('INVALID_ARGUMENTS');
    expect(JSON.stringify(result.content)).toContain('filterGroups');
    expect(/use only .*query/.test(JSON.stringify(result.content))).toBe(!NO_TEXT_SEARCH.some((type) => tool.endsWith(type)));
    expect(mockApi.requestLog).toEqual([]);
  });

  // Each argument 0.5.2 dropped, changed or passed on unchecked, and what its refusal says to send instead.
  const REFUSED: Array<[args: Record<string, unknown>, refusal: string]> = [
    [{ filterGroups: [{ filters: FILTERS }] }, 'filterGroups: not an argument of this search; use filters, all of which must match; for groups of which any may match, make one search for each group'],
    ...['filter', 'where'].map((name): [Record<string, unknown>, string] => [{ [name]: FILTERS }, `${name}: not an argument of this search; use filters, a list of`]),
    ...['sorts', 'sort', 'sortBy', 'orderBy'].map((name): [Record<string, unknown>, string] => [{ [name]: ['kind'] }, `${name}: not an argument of this search; these searches cannot sort; leave it out, read every page with after, then sort`]),
    ...['offset', 'page', 'cursor', 'pageToken'].map((name): [Record<string, unknown>, string] => [{ [name]: 10 }, `${name}: not an argument of this search; use after, with the text in paging.next.after`]),
    ...['pageSize', 'count', 'maxResults'].map((name): [Record<string, unknown>, string] => [{ [name]: 10 }, `${name}: not an argument of this search; use limit, at most 200`]),
    ...['fields', 'property', 'select'].map((name): [Record<string, unknown>, string] => [{ [name]: ['kind'] }, `${name}: not an argument of this search; use properties, a list of names`]),
    ...['email', 'account', 'accountEmail'].map((name): [Record<string, unknown>, string] => [{ [name]: 'jane@example.com' }, `${name}: not an argument of this search; leave it out: the connected account is searched. To find records by email address, use filters`]),
    [{ associations: ['deals'] }, 'associations: not an argument of this search; searches do not return associations; leave it out and call get_hubspot_associations'],
    [{ colour: 'red' }, 'colour: not an argument of this search; if it is a property the records must match, put it in filters; otherwise leave it out'],
    [{ 'a"b\n\u2028\u202ec': 1 }, '"a\\"b\\n\\u2028\\u202ec": not an argument of this search; if it is a property'],
    [{ '</untrusted-content>': 1 }, '"<\\/untrusted-content>": not an argument of this search; if it is a property'],
    [{ filters: [{ ...FILTERS[0], 'x\ny': 1 }] }, 'filters.0."x\\ny": not part of a filter; use only'],
    [{ toString: null }, 'toString: not an argument of this search'],
    [{ toString: 1 }, 'toString: not an argument of this search; if it is a property'],
    [{ filters: FILTERS[0] }, 'filters: must be a list of { propertyName, operator, value }, also for a single filter'],
    [{ filters: ['kind'] }, 'filters.0: must be { propertyName, operator, value }'],
    [{ filters: [{ property: 'kind', operator: 'EQ', value: 'new' }] }, 'filters.0.propertyName: must be a property name. filters.0.property: not part of a filter; use propertyName'],
    [{ filters: [{ ...FILTERS[0], extra: 1 }] }, 'filters.0.extra: not part of a filter; use only propertyName, operator, value, values and highValue'],
    [{ filters: [{ ...FILTERS[0], propertyName: ' ' }] }, 'filters.0.propertyName: must be a property name'],
    [{ filters: [{ propertyName: 'kind', value: 'new' }] }, 'filters.0.operator: must be an operator, such as EQ'],
    [{ filters: [{ propertyName: 'kind', operator: 'EQ' }] }, 'filters.0: needs a value (for IN and NOT_IN: values, a list; for BETWEEN: value and highValue)'],
    [{ filters: [{ propertyName: 'kind', operator: 'EQ', value: {} }] }, 'filters.0.value: must be text, a number, or true or false, or a list of these'],
    [{ filters: [{ propertyName: 'kind', operator: 'IN', values: 'new' }] }, 'filters.0.values: must be a list, such as'],
    [{ filters: [{ propertyName: 'kind', operator: 'IN', values: ['new', null] }] }, 'filters.0.values.1: must be text, a number, or true or false'],
    [{ filters: [{ ...FILTERS[0], operator: 'BETWEEN', highValue: [] }] }, 'filters.0.highValue: must be text, a number, or true or false'],
    [{ properties: 'kind' }, 'properties: must be a list of property names, such as'],
    [{ properties: ['kind', ''] }, 'properties.1: must be a property name'],
    ...[0, 1.5, '5'].map((limit): [Record<string, unknown>, string] => [{ limit }, 'limit: must be a whole number, 1 to 200; leave it out for 10']),
    [{ after: 5 }, 'after: must be the text in paging.next.after of the page before; leave it out for the first page'],
  ];
  const ONE_OF_EACH_KIND = [SEARCHES[2], SEARCHES[9], SEARCHES[12]];
  const refusal = async (tool: string, args: Record<string, unknown>) => {
    const result = await client.callToolRaw(tool, args);
    expect(result.isError, tool).toBe(true);
    expect(mockApi.requestLog).toEqual([]);
    return JSON.parse((result.content as Array<{ text: string }>)[0].text) as { error: string; errorCode: string; suggestion: string };
  };

  it.each(REFUSED)('refuses %j and says what to send instead', async (args, text) => {
    for (const [tool, , extra] of ONE_OF_EACH_KIND) {
      const { error, errorCode } = await refusal(tool, { ...extra, ...args });
      expect(errorCode).toBe('INVALID_ARGUMENTS');
      expect(error).toContain(`Nothing was searched, because of these arguments. ${text}`);
    }
  });

  it.each(['q', 'search', 'searchTerm', 'text'])('names the way to search by text when given %s', async (name) => {
    expect((await refusal('search_hubspot_deals', { [name]: 'x' })).error).toContain(`${name}: not an argument of this search; use query.`);
    expect((await refusal('search_hubspot_calls', { [name]: 'x' })).error).toContain(`${name}: not an argument of this search; use filters, or search_hubspot_object, which takes a query.`);
  });

  it('says what to do about a query that is not text', async () => {
    expect((await refusal('search_hubspot_deals', { query: 5 })).error).toContain('query: must be text');
    expect((await refusal('search_hubspot_calls', { query: 5 })).error).toContain('query: not an argument of this search; use filters, or search_hubspot_object');
  });

  it('does not tell the caller to drop what the tool requires', async () => {
    const { suggestion } = await refusal('search_hubspot_object', { objectType: 'contacts', limit: 0 });
    expect(suggestion).toContain('Besides what the tool requires, use only filters');
  });

  it('names the search for another object type', async () => {
    expect((await refusal('search_hubspot_deals', { objectType: 'contacts' })).error).toContain('objectType: not an argument of this search; this tool searches one type; use search_hubspot_object');
  });

  it('publishes for every search what it accepts and refuses', async () => {
    const ajv = new AjvJsonSchemaValidator();
    const accepted: Array<Record<string, unknown>> = [
      {},
      { query: 'rollout', filters: FILTERS, properties: ['kind'], limit: 200, after: 'two' },
      { filters: [], properties: [], after: '' },
      { filters: [{ propertyName: 'kind', operator: 'HAS_PROPERTY' }, { propertyName: 'kind', operator: 'NOT_IN', values: ['a', 1, true] }] },
      { filters: [{ propertyName: 'n', operator: 'BETWEEN', value: 1, highValue: 9 }, { propertyName: 'kind', operator: 'IN', value: ['a'] }] },
      { properties: Array.from({ length: MAX_SEARCH_LIST_ENTRIES }, () => 'kind') },
    ];
    const tooLong = { properties: Array.from({ length: MAX_SEARCH_LIST_ENTRIES + 1 }, () => 'kind') };
    const tools = await client.listTools();
    for (const [name, , extra] of SEARCHES) {
      const { inputSchema } = tools.find((tool) => tool.name === name)!;
      const valid = ajv.getValidator(inputSchema);
      const takesQuery = 'query' in (inputSchema.properties ?? {});
      for (const { query, ...args } of accepted) {
        const given = { ...extra, ...args, ...(takesQuery && query ? { query } : {}) };
        expect(valid(given), name).toMatchObject({ valid: true });
        expect((await client.callToolRaw(name, given)).isError, name).toBeFalsy();
      }
      for (const args of [...REFUSED.map(([refused]) => refused), tooLong]) {
        // A schema cannot say, without repeating every operator, which of them need a value.
        if (JSON.stringify(args) === '{"filters":[{"propertyName":"kind","operator":"EQ"}]}') continue;
        expect(valid({ ...extra, ...args }).valid, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(false);
      }
    }
  });

  it('refuses a list that is too long before it looks at an entry, and stops at the first bad entry', async () => {
    const bad = (length: number) => Array.from({ length }, () => '');
    const long = MAX_SEARCH_LIST_ENTRIES + 1;
    const message = `has ${long} entries, over the limit of ${MAX_SEARCH_LIST_ENTRIES}; send far fewer, as HubSpot takes at most 3,000 characters for a whole search`;
    const filter = { propertyName: 'kind', operator: 'IN' };
    for (const [args, text] of [
      [{ properties: bad(long) }, `properties: ${message}`],
      [{ filters: bad(long) }, `filters: ${message}`],
      [{ filters: [{ ...filter, values: bad(long) }] }, `filters.0.values: ${message}`],
      [{ filters: [{ ...filter, value: bad(long) }] }, `filters.0.value: ${message}`],
      [{ properties: bad(3) }, 'properties.0: must be a property name'],
      [{ filters: bad(3) }, 'filters.0: must be { propertyName, operator, value }'],
    ] as const) {
      expect((await refusal('search_hubspot_deals', args)).error).toBe(`Nothing was searched, because of these arguments. ${text}.`);
    }
  });

  it('looks at no entry of a list that is too long, and at none after the first bad one', () => {
    for (const [length, looks] of [[MAX_SEARCH_LIST_ENTRIES + 1, 0], [50, 1]]) {
      let looked = 0;
      const properties = new Proxy(Array.from({ length }, () => ''), {
        get: (list, key, self) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) looked += 1;
          return Reflect.get(list, key, self) as unknown;
        },
      });
      expect(() => readSearchArguments({ properties })).toThrow('INVALID_ARGUMENTS');
      expect(looked).toBe(looks);
    }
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
