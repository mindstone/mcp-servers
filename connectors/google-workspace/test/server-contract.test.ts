/**
 * Records the connector's MCP contract through a real SDK client and server.
 * To replace the recorded outcomes intentionally, run from this connector:
 * RECORD_SERVER_CONTRACT=1 npm test -- test/server-contract.test.ts
 * Review the resulting fixture diff before using it as a new baseline.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ErrorCode, McpError, ResultSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GSuiteServer } from '../src/tools/server.js';
import { AccountError } from '../src/modules/accounts/types.js';
import { CalendarError } from '../src/modules/calendar/types.js';
import { createGoogleRetryConfig, markMayHaveWritten } from '../src/utils/google-retry.js';
import { differentialVariants, fileOperands, readMeta, seeds, variants, type Args, type Seed } from './fixtures/server-contract/corpus.js';

type Invocation = { handler: string; arguments: unknown[] };
type WireReply = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
type ToolResult = { content: { type: string; text: string }[]; isError?: boolean; structuredContent?: Args; _meta?: Args };
type Outcome = { accepted: boolean; message?: string; calls: Invocation[] };
type Override = { handler: string; run: 'real' | (() => unknown) };

const mocks = vi.hoisted(() => {
  const state = {
    calls: [] as Invocation[],
    sendPassedGuard: false,
    override: undefined as Override | undefined,
    authMode: 'bridge',
  };
  const reachedSendBusinessLogic = new Error('Reached send business logic');
  const accountManager = {
    get authMode() { return state.authMode; },
    listAccounts: async () => [],
    withTokenRenewal: async (_email: string, operation: () => unknown) => operation(),
  };
  const services = {
    drive: { listFiles: vi.fn(), downloadFile: vi.fn(), deleteFile: vi.fn() },
    docs: { copyTab: vi.fn() },
    sheets: { updateValues: vi.fn() },
    gmail: { initialize: vi.fn(), getMessage: vi.fn(), sendEmail: vi.fn() },
  };

  function handlers(domain: string, originals: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(originals).map(([name, original]) => {
      if (!name.startsWith('handle') || typeof original !== 'function') return [name, original];
      const handler = domain + '.' + name;
      return [name, async (...args: unknown[]) => {
        state.calls.push({ handler, arguments: structuredClone(args) });
        if (state.override?.handler === handler) {
          return state.override.run === 'real' ? original(...args) : state.override.run();
        }
        if (name === 'handleSendWorkspaceEmail') {
          try {
            return await original(...args);
          } catch (error) {
            if (error !== reachedSendBusinessLogic) throw error;
            state.sendPassedGuard = true;
          }
        }
        return 'Fixture handler reached';
      }];
    }));
  }
  return { state, reachedSendBusinessLogic, accountManager, handlers, services };
});

vi.mock('../src/tools/account-handlers.js', async original => mocks.handlers('account', await original()));
vi.mock('../src/tools/gmail-handlers.js', async original => mocks.handlers('gmail', await original()));
vi.mock('../src/tools/calendar-handlers.js', async original => mocks.handlers('calendar', await original()));
vi.mock('../src/tools/drive-handlers.js', async original => mocks.handlers('drive', await original()));
vi.mock('../src/tools/contacts-handlers.js', async original => mocks.handlers('contacts', await original()));
vi.mock('../src/tools/docs-handlers.js', async original => mocks.handlers('docs', await original()));
vi.mock('../src/tools/slides-handlers.js', async original => mocks.handlers('slides', await original()));
vi.mock('../src/tools/sheets-handlers.js', async original => mocks.handlers('sheets', await original()));
vi.mock('../src/tools/comments-handlers.js', async original => mocks.handlers('comments', await original()));
vi.mock('../src/tools/tasks-handlers.js', async original => mocks.handlers('tasks', await original()));
vi.mock('../src/tools/forms-handlers.js', async original => mocks.handlers('forms', await original()));
vi.mock('../src/tools/chat-handlers.js', async original => mocks.handlers('chat', await original()));
vi.mock('../src/tools/meet-handlers.js', async original => mocks.handlers('meet', await original()));

vi.mock('../src/modules/accounts/index.js', async original => ({
  ...await original<Record<string, unknown>>(),
  getAccountManager: () => mocks.accountManager,
  resolveEmail: async () => {
    // Send reaches this only after both early checks and its own argument assertion.
    if (!mocks.state.override) throw mocks.reachedSendBusinessLogic;
    return 'avery@example.com';
  },
}));
vi.mock('../src/modules/drive/index.js', async original => ({
  ...await original<Record<string, unknown>>(),
  getDriveService: async () => mocks.services.drive,
}));
vi.mock('../src/modules/docs/index.js', async original => ({
  ...await original<Record<string, unknown>>(),
  getDocsService: () => mocks.services.docs,
}));
vi.mock('../src/modules/sheets/index.js', async original => ({
  ...await original<Record<string, unknown>>(),
  getSheetsService: () => mocks.services.sheets,
}));
vi.mock('../src/modules/gmail/index.js', async original => ({
  ...await original<Record<string, unknown>>(),
  getGmailService: () => mocks.services.gmail,
}));

const recording = process.env.RECORD_SERVER_CONTRACT === '1';
const differentialMode = process.env.SERVER_CONTRACT_DIFFERENTIAL;
const fixture = (name: string) => new URL('./fixtures/server-contract/' + name, import.meta.url);
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
function checkFixture(name: string, actual: unknown) {
  if (recording) writeFileSync(fixture(name), pretty(actual));
  else expect(actual).toEqual(JSON.parse(readFileSync(fixture(name), 'utf8')));
}

async function connection(negotiate: boolean) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'contract-test', version: '1' }, {
    capabilities: negotiate ? { experimental: { 'files/readModes': { version: 1 } } } : {},
  });
  const facade = new GSuiteServer() as unknown as { server: Server };
  const sent: WireReply[] = [];
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (message, options) => {
    // In-memory transport ordinarily passes object references. Serialize before
    // SDK client parsing, as the real stdio transport does.
    const wire = JSON.parse(JSON.stringify(message)) as JSONRPCMessage;
    if ('result' in wire) sent.push({ result: wire.result });
    if ('error' in wire) sent.push({ error: wire.error });
    await send(wire, options);
  };
  const sendRequest = clientTransport.send.bind(clientTransport);
  clientTransport.send = async (message, options) => {
    await sendRequest(JSON.parse(JSON.stringify(message)), options);
  };
  await facade.server.connect(serverTransport);
  await client.connect(clientTransport);
  const initialize = sent.shift();
  const request = async (method: string, params?: Args) => {
    const error = await client.request({ method, params }, ResultSchema).then(() => undefined, error => error);
    expect(sent, method).toHaveLength(1);
    const response = sent.shift()!;
    if (error !== undefined && (!('error' in response) || !(error instanceof McpError))) throw error;
    return response;
  };
  return { client, initialize, request };
}

type Connection = Awaited<ReturnType<typeof connection>>;
let central: Connection;
let standalone: Connection;

beforeAll(async () => {
  central = await connection(true);
  standalone = await connection(false);
});
afterAll(async () => {
  await central?.client.close();
  await standalone?.client.close();
});

async function invoke(conn: Connection, tool: string, args?: unknown, meta?: Args) {
  mocks.state.calls = [];
  mocks.state.sendPassedGuard = false;
  const response = await conn.request('tools/call', {
    name: tool,
    ...(args === undefined ? {} : { arguments: args }),
    ...(meta === undefined ? {} : { _meta: meta }),
  });
  return { response, calls: mocks.state.calls };
}

function toolResult(reply: WireReply): ToolResult {
  if ('error' in reply) throw new Error('Unexpected protocol error: ' + JSON.stringify(reply.error));
  return reply.result as ToolResult;
}

async function observe(seed: Seed, args: Args): Promise<Outcome> {
  const { response, calls } = await invoke(central, seed.tool, args, readMeta(seed.tool));
  const result = toolResult(response);
  const accepted = result.isError !== true;
  if (accepted && seed.tool === 'send_workspace_email') expect(mocks.state.sendPassedGuard).toBe(true);
  if (accepted) return { accepted, calls };
  const body = JSON.parse(result.content[0].text) as { error_detail?: string; action_required?: string; message?: string };
  // For a thrown guard error, action_required is generic and error_detail
  // contains the exact legacy diagnostic, including the Drive TypeError.
  return { accepted, message: body.message ?? body.error_detail ?? body.action_required, calls };
}

// Message indexes address the recorded dictionary. A null index means no diagnostic.
type StoredRow =
  | [label: string, accepted: true, callsHash: string]
  | [label: string, accepted: true, message: number | null, calls: Invocation[]]
  | [label: string, accepted: false, message: number | null, handlers?: string[]];
type RecordedCorpus = { messages: string[]; tools: Record<string, StoredRow[]> };
type Census = Record<string, Outcome>;
const rowFile = 'corpus.json';
const readCensus = (): Census => JSON.parse(readFileSync(fixture('dispatch.json'), 'utf8'));

function hashCalls(calls: Invocation[]): string {
  const json = JSON.stringify(calls, (_key, value: unknown) => {
    // Reserve NUL-prefixed strings for values JSON would otherwise omit or turn into null.
    // Escape the prefix on real strings so they can't collide with those values.
    if (value === undefined) return '\0undefined';
    if (typeof value === 'number' && !Number.isFinite(value)) return '\0' + value;
    if (typeof value === 'string' && value.startsWith('\0')) return '\0' + value;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const object = value as Args;
      return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
    }
    return value;
  });
  return createHash('sha256').update(json).digest('hex').slice(0, 12);
}

describe.skipIf(Boolean(differentialMode))('server contract', () => {
  it('preserves initialize and the transport tools/list result in wire order', async () => {
    const initialized = central.initialize;
    if (!initialized || !('result' in initialized)) throw new Error('Expected initialize result');
    const initializeResult = initialized.result as { serverInfo: { version: string } };
    const { version, ...serverInfo } = initializeResult.serverInfo;
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(version).toBe(manifest.version);
    checkFixture('initialize.json', { ...initialized, result: { ...initializeResult, serverInfo } });
    const listing = await central.request('tools/list');
    if ('error' in listing) throw new Error(listing.error.message);
    const result = listing.result as { tools: { name: string }[]; _meta: { aliases: Record<string, string> } };
    expect(result.tools.map(tool => tool.name)).toEqual(seeds.map(seed => seed.tool));
    expect(new Set(result.tools.map(tool => tool.name)).size).toBe(123);
    if (recording) writeFileSync(fixture('tools-list.json'), pretty(result));
    else expect(pretty(result)).toBe(readFileSync(fixture('tools-list.json'), 'utf8'));
  });

  it('preserves protocol rejections, precheck order and resources', async () => {
    const results: Record<string, unknown> = {};
    for (const [label, args] of Object.entries({ null: null, array: [], string: 'sample', number: 7 })) {
      results[label] = await invoke(standalone, 'search_workspace_emails', args);
    }
    results.omitted = await invoke(standalone, 'search_workspace_emails');
    results.absentName = await standalone.request('tools/call', { arguments: {} });
    results.unknownName = await invoke(standalone, 'list_workspace_account', { expected_thread_id: 'thread-sample' });
    results.wrongToolForExpectedThread = await invoke(standalone, 'search_workspace_emails', { expected_thread_id: 'thread-sample', email: false });
    results.missingContextBeforeLookup = await invoke(central, 'missing-tool');
    results.invalidContext = await invoke(central, 'create_workspace_draft', {}, { 'files/readMode': { mode: 'central', reads: [], version: 2 } });
    results.argumentsMetaIsNotRequestMeta = await invoke(central, 'create_workspace_draft', { _meta: readMeta('create_workspace_draft') });
    results.centralWithRead = await invoke(central, 'create_workspace_draft', {}, readMeta('create_workspace_draft'));
    results.standaloneNegotiated = await invoke(central, 'create_workspace_draft', {}, readMeta('search_workspace_emails'));
    results.standaloneUnnegotiated = await invoke(standalone, 'create_workspace_draft', {}, readMeta('create_workspace_draft'));
    mocks.state.authMode = 'unconfigured';
    try {
      results.unconfigured = await invoke(standalone, 'search_workspace_emails', { email: false });
      results.unconfiguredBeforeGuard = await invoke(standalone, 'trash_drive_file', { file_id: false });
      results.expectedThreadBeforeUnconfigured = await invoke(standalone, 'search_workspace_emails', { expected_thread_id: 'thread-sample' });
      results.unknownBeforeUnconfigured = await invoke(standalone, 'list_workspace_account', {});
      results.listInUnconfigured = await invoke(standalone, 'list_workspace_accounts');
    } finally {
      mocks.state.authMode = 'bridge';
    }
    results.unknownResource = await standalone.request('resources/read', { uri: 'ui://example.com/unknown' });
    checkFixture('protocol.json', results);
    checkFixture('compose-resource.json', await standalone.request('resources/read', { uri: 'ui://google-workspace/compose-email' }));
  });

  it('dispatches the 123 canonical seeds to their recorded handlers and file-read contexts', async () => {
    const actual: Census = {};
    for (const seed of seeds) {
      const outcome = await observe(seed, seed.args);
      expect(outcome, seed.tool).toMatchObject({ accepted: true, calls: [{ handler: expect.stringMatching(/^\w+\.handle\w+$/) }] });
      actual[seed.tool] = outcome;
    }
    checkFixture('dispatch.json', actual);
  });

  it('preserves all published aliases', async () => {
    const listing = JSON.parse(readFileSync(fixture('tools-list.json'), 'utf8')) as { _meta: { aliases: Record<string, string> } };
    const census = readCensus();
    const byName = new Map(seeds.map(seed => [seed.tool, seed]));
    for (const [alias, name] of Object.entries(listing._meta.aliases)) {
      const seed = byName.get(name)!;
      const { response, calls } = await invoke(central, alias, seed.args, readMeta(name));
      expect({ accepted: toolResult(response).isError !== true, calls }, alias).toEqual(census[name]);
    }
  });

  it('matches the generated argument corpus', async () => {
    const census = readCensus();
    const recorded: RecordedCorpus = recording ? { messages: [], tools: {} } : JSON.parse(readFileSync(fixture(rowFile), 'utf8'));
    for (const seed of seeds) {
      const actual: StoredRow[] = [];
      const expected = recorded.tools[seed.tool];
      const rows = variants(seed);
      if (!recording) expect(rows.length, seed.tool).toBe(expected.length);
      for (const [index, row] of rows.entries()) {
        const { accepted, message, calls } = await observe(seed, row.args);
        const label = seed.tool + ' / ' + row.label;
        try {
          if (accepted) expect(calls.map(call => call.handler), label).toEqual(census[seed.tool].calls.map(call => call.handler));
          if (recording && message !== undefined && !recorded.messages.includes(message)) recorded.messages.push(message);
          const messageIndex = message === undefined ? null : recorded.messages.indexOf(message);
          if (messageIndex === -1) throw new Error(label + ' produced an unrecorded diagnostic: ' + message);
          let stored: StoredRow;
          if (accepted) {
            stored = row.full ? [row.label, true, messageIndex, calls] : [row.label, true, hashCalls(calls)];
          } else {
            // Send can reject inside its handler. Other rejected rows have no call.
            stored = calls.length > 0
              ? [row.label, false, messageIndex, calls.map(call => call.handler)]
              : [row.label, false, messageIndex];
          }
          if (recording) actual.push(stored);
          else expect(JSON.parse(JSON.stringify(stored)), label).toEqual(expected[index]);
        } catch (error) {
          if (error instanceof Error) {
            error.message += '\nRecorded calls:\n' + inspect(calls, { depth: null, maxArrayLength: null, maxStringLength: null });
          }
          throw error;
        }
      }
      if (recording) recorded.tools[seed.tool] = actual;
    }
    if (recording) {
      const entries = Object.entries(recorded.tools).map(([tool, rows]) =>
        '    ' + JSON.stringify(tool) + ': [\n' + rows.map(row => '      ' + JSON.stringify(row)).join(',\n') + '\n    ]');
      const messages = recorded.messages.map(message => '    ' + JSON.stringify(message));
      writeFileSync(fixture(rowFile), '{\n  "messages": [\n' + messages.join(',\n') +
        '\n  ],\n  "tools": {\n' + entries.join(',\n') + '\n  }\n}\n');
    }
  }, 60_000);

  it('preserves each result shaping branch and full thrown and returned envelopes', async () => {
    checkFixture('results.json', await captureResults());
  });

  const overwriteAdvice = "The copy replaced the existing tab's previous content. Restore its earlier content from the document's version history if needed.";
  const preserveSource = 'Do not delete or reset the source until the copy is confirmed.';
  const checkOmissions = 'Check what was left out.';
  const chipFallback = 'The copy replaced 2 smart chips with links.';
  const exclusions = 'Not copied: headers and footers, sub-tabs';
  const indentStart = 'paragraphStyle.indentStart';
  const indentEnd = 'paragraphStyle.indentEnd';
  it.each([
    {
      count: 1,
      mismatches: [{ paragraphIndex: 2, kind: indentStart }],
      notCopied: {},
      chipFallbacks: [],
      expected: `1 difference (paragraph 3 indentStart). ${overwriteAdvice} ${preserveSource} ${exclusions}.`,
    },
    {
      count: 6,
      mismatches: [
        { paragraphIndex: 0, kind: indentStart }, { paragraphIndex: 0, kind: indentEnd },
        { paragraphIndex: 1, kind: indentStart }, { paragraphIndex: 1, kind: indentEnd },
        { paragraphIndex: 2, kind: indentStart },
      ],
      notCopied: { positionedObject: 1 },
      chipFallbacks: [],
      expected: `6 differences (first: paragraph 1 indentStart, paragraph 1 indentEnd, paragraph 2 indentStart, paragraph 2 indentEnd, paragraph 3 indentStart). ${overwriteAdvice} ${preserveSource} ${checkOmissions} ${exclusions}, floating images (1).`,
    },
    {
      count: 4_000_000_000,
      mismatches: Array.from({ length: 5 }, (_, index) => ({ paragraphIndex: 999_999_999 + index, kind: indentStart })),
      notCopied: { positionedObject: 1, inlineObjectElement: 2 },
      chipFallbacks: [{ title: 'Linked example A' }, { title: 'Linked example B' }],
      expected: `4000000000 differences. ${overwriteAdvice} ${chipFallback} ${preserveSource} ${checkOmissions} ${exclusions}, floating images (1), images (2).`,
    },
    {
      count: 2,
      mismatches: [{ paragraphIndex: 2, kind: indentStart }, { paragraphIndex: 2, kind: indentEnd }],
      notCopied: {
        inlineObjectElement: 1, positionedObject: 1, footnoteReference: 1, equation: 1, horizontalRule: 1,
        columnBreak: 1, autoText: 1, tableOfContents: 1, person: 1, dateElement: 1, richLink: 1,
      },
      chipFallbacks: [],
      expected: `2 differences. ${overwriteAdvice} ${preserveSource} ${checkOmissions} ${exclusions} and other items. See the copy report for counts by kind.`,
    },
  ])('reports $count tab copy differences within the toast limit', async ({ count, mismatches, notCopied, chipFallbacks, expected }) => {
    mocks.services.docs.copyTab.mockResolvedValueOnce({ success: true, data: {
      mode: 'overwrite', documentId: 'sample-document',
      source: { path: 'Sample source', tabId: 'source-sample' },
      target: { path: 'Sample target', tabId: 'target-sample' },
      verification: {
        passed: false, mismatchCount: count, mismatches,
      },
      chipFallbacks, chipsCopied: 0, convertedToText: { people: 0, dates: 0 },
      namedStylesCopied: 0, notCopied, notes: [], requests: 4, rounds: 2, durationMs: 1250,
    } });
    mocks.state.override = { handler: 'docs.handleCopyDocumentTab', run: 'real' };
    try {
      const { response } = await invoke(standalone, 'copy_workspace_document_tab', {
        document_id: 'sample-document', source_tab_id: 'source-sample', target_tab_id: 'target-sample',
      });
      const result = toolResult(response);
      expect(result.isError).toBe(true);
      const { error, detail } = JSON.parse(result.content[0].text);
      expect(error).toBe(`The tab copy did not match the source. Found ${expected}`);
      expect(error.length).toBeLessThanOrEqual(500);
      for (const { paragraphIndex, kind } of mismatches) {
        expect(detail).toContain(`paragraph ${paragraphIndex + 1} ${kind}`);
      }
      if (notCopied.richLink) expect(detail).toContain('smart chips without a link (1)');
    } finally {
      mocks.state.override = undefined;
    }
  });
});

if (differentialMode) it('compares the larger server differential corpus', async () => {
  const domains = process.env.SERVER_CONTRACT_DOMAINS?.split(',');
  const output = process.env.SERVER_CONTRACT_DIFFERENTIAL_PATH;
  if (!domains || !output || !['record', 'compare'].includes(differentialMode ?? '')) {
    throw new Error('Set SERVER_CONTRACT_DIFFERENTIAL=record|compare, SERVER_CONTRACT_DOMAINS and SERVER_CONTRACT_DIFFERENTIAL_PATH.');
  }
  const record = differentialMode === 'record';
  const lines = record ? [] : readFileSync(output, 'utf8').trimEnd().split('\n');
  if (record) writeFileSync(output, '');
  let index = 0;
  let toolCount = 0;
  for (const seed of seeds.filter(seed => domains.includes(seed.domain))) {
    toolCount++;
    const chunk: string[] = [];
    for (const row of differentialVariants(seed)) {
      const actual = { tool: seed.tool, case: row.label, input: row.args, ...await observe(seed, row.args) };
      if (record) chunk.push(JSON.stringify(actual));
      else {
        const expected = lines[index];
        if (JSON.stringify(actual) !== expected) expect(JSON.parse(JSON.stringify(actual)), seed.tool + ' / ' + row.label).toEqual(JSON.parse(expected ?? 'null'));
      }
      index++;
    }
    if (record) appendFileSync(output, chunk.join('\n') + '\n');
  }
  expect(toolCount).toBeGreaterThan(0);
  if (!record) expect(index).toBe(lines.length);
  console.info(`${differentialMode}: ${index} rows for ${toolCount} tools across ${domains.join(', ')}`);
}, 60_000);

const accountCodes: AccountError['code'][] = [
  'ACCOUNTS_LOAD_ERROR', 'ACCOUNTS_PARSE_ERROR', 'ACCOUNTS_READ_ERROR', 'ACCOUNTS_SAVE_ERROR',
  'ACCOUNT_NOT_FOUND', 'AUTH_CODE_ERROR', 'AUTH_NOT_CONFIGURED', 'AUTH_NOT_READY', 'AUTH_REQUIRED',
  'CONFIG_PATH_INVALID', 'CREDENTIAL_FILE_REFUSED', 'DUPLICATE_ACCOUNT', 'HOST_ORCHESTRATED_AUTH_REQUIRED',
  'INVALID_EMAIL', 'MODULE_NOT_INITIALIZED', 'NO_ACCOUNTS', 'SANITIZED_SLUG_COLLISION', 'TEMPORARY_AUTH_ERROR',
  'TOKEN_CORRUPT', 'TOKEN_DELETE_ERROR', 'TOKEN_LOAD_ERROR', 'TOKEN_PERMISSION_DENIED', 'TOKEN_REFRESH_ERROR',
  'TOKEN_RENEWAL_FAILED', 'TOKEN_SAVE_ERROR', 'TOKEN_SCHEMA_UNSUPPORTED', 'VALIDATION_ERROR',
];

function googleError(status: number, message: string, reason?: string) {
  return Object.assign(new Error(message), { response: { status, data: { error: { errors: reason ? [{ reason }] : [] } } } });
}

function exhaustedFailure() {
  const error = Object.assign(googleError(403, 'Quota exceeded per minute', 'rateLimitExceeded'), {
    config: { method: 'GET', retryConfig: { currentRetryAttempt: 7 } },
  });
  const { shouldRetry } = createGoogleRetryConfig();
  if (!shouldRetry) throw new Error('Expected Google retry classifier');
  shouldRetry(error as unknown as Parameters<typeof shouldRetry>[0]);
  return error;
}

async function captureResults() {
  const results: Record<string, unknown> = {};
  async function add(label: string, tool: string, args: Args, override?: Override) {
    mocks.state.override = override;
    try {
      results[label] = await invoke(standalone, tool, args);
    } finally {
      mocks.state.override = undefined;
    }
  }

  const search = 'search_workspace_emails';
  const searchHandler = 'gmail.handleSearchWorkspaceEmails';
  const demo = { subject: 'Sample message' };
  const views: Record<string, unknown> = {
    undefined: undefined,
    null: null,
    string: 'Plain text result',
    false: false,
    object: { b: 2, a: ['sample', null], _meta: { example: 'metadata' } },
    objectWithInvalidMeta: { data: 'sample', _meta: 'inline string' },
    inlineUi: { text: 'Open the composer', structuredContent: demo, _meta: { ui: { resourceUri: 'ui://example.com/compose' }, test: 'inline' } },
    inlineUiWithoutStructuredContent: { text: 'Open the composer', _meta: { ui: { resourceUri: 'ui://example.com/compose' } } },
    mcp: { content: [{ type: 'text', text: 'already encoded' }], structuredContent: demo, isError: false, _meta: { test: 'passthrough' } },
    mcpError: { content: [{ type: 'text', text: 'existing failure' }], structuredContent: demo, isError: true, _meta: { test: 'passthrough' } },
    emptyMcp: { content: [] },
    nonTextMcp: { content: [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }], isError: false },
    invalidMcpFlag: { content: [{ type: 'text', text: 'sample' }], isError: 'invalid' },
  };
  for (const [label, value] of Object.entries(views)) {
    await add('shape: ' + label, search, {}, { handler: searchHandler, run: () => value });
  }

  const accountFailure = (code: AccountError['code']) => new AccountError('Sample account problem', code, 'Reconnect the sample account.');
  const thrown: Record<string, unknown> = {
    invalidParams: new McpError(ErrorCode.InvalidParams, 'Sample invalid argument'),
    invalidRequest: new McpError(ErrorCode.InvalidRequest, 'Sample invalid request'),
    calendarConflict: new CalendarError('The event changed during the write.', 'CONFLICT', 'Read the event before trying again.'),
    calendarConflictWrapped: new Error('Wrapper', { cause: new CalendarError('The event changed during the write.', 'CONFLICT') }),
    googleAuth: googleError(401, 'Invalid Credentials'),
    googleDaily: googleError(403, 'Daily Limit Exceeded', 'dailyLimitExceeded'),
    googleShortWindow: googleError(429, 'Too many requests', 'rateLimitExceeded'),
    googleExhausted: exhaustedFailure(),
    googleRefused: googleError(403, 'Sample forbidden detail'),
    googleNotFound: googleError(404, 'Sample missing item'),
    googleTemporary: googleError(503, 'Sample service unavailable'),
    googleOther: googleError(400, 'Sample bad request'),
    googleCodeIsNotAuth: Object.assign(googleError(403, 'Sample provider code'), { code: 'AUTH_REQUIRED' }),
    partlyRanAuth: markMayHaveWritten(accountFailure('AUTH_REQUIRED')),
    partlyRanAccount: markMayHaveWritten(accountFailure('TOKEN_LOAD_ERROR')),
    partlyRanGoogle: markMayHaveWritten(googleError(503, 'Sample write uncertainty')),
    partlyRanInvalidParams: markMayHaveWritten(new McpError(ErrorCode.InvalidParams, 'Sample incomplete write')),
    ordinaryError: new Error('Sample unexpected error'),
    stringError: 'Sample thrown string',
    unavailableDetail: undefined,
    ...Object.fromEntries(accountCodes.map(code => ['account ' + code, accountFailure(code)])),
  };
  for (const [label, error] of Object.entries(thrown)) {
    await add('thrown: ' + label, search, {}, { handler: searchHandler, run: () => { throw error; } });
  }
  await add('thrown: argument guard', search, { email: 123 });

  const gmail = { tool: 'send_workspace_email', handler: 'gmail.handleSendWorkspaceEmail' };
  const email = { to: ['morgan@example.com'], subject: 'Sample subject', body: 'Sample body' };
  await add('gmail: expected reply before attachment and guard', gmail.tool, {
    expected_thread_id: ' ', attachments: [{ expected_sha256: 'invalid' }], email: false,
  });
  await add('gmail: attachment verification before guard', gmail.tool, {
    expected_thread_id: 'thread-sample', reply_to_message_id: 'message-sample',
    attachments: [{ expected_sha256: 'invalid' }], email: false,
  });
  await add('gmail: recipient diagnostic interpolates caller input', gmail.tool, { ...email, recipient: 'morgan@example.com' }, { handler: gmail.handler, run: 'real' });
  await add('gmail: business validation of empty recipients', gmail.tool, { ...email, to: [] }, { handler: gmail.handler, run: 'real' });

  const verifiedReply = { ...email, expected_thread_id: 'thread-sample', reply_to_message_id: 'message-sample' };
  const realSend = { handler: gmail.handler, run: 'real' } as const;
  mocks.services.gmail.getMessage.mockResolvedValueOnce({ id: 'message-sample', threadId: 'other-thread' });
  await add('gmail: requested thread mismatch', gmail.tool, verifiedReply, realSend);
  mocks.services.gmail.getMessage.mockRejectedValueOnce(new Error('Synthetic lookup failure'));
  await add('gmail: reply lookup failed', gmail.tool, verifiedReply, realSend);
  expect(mocks.services.gmail.getMessage.mock.calls).toEqual([
    ['avery@example.com', 'message-sample', ['Subject']],
    ['avery@example.com', 'message-sample', ['Subject']],
  ]);

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'gmail-contract-')));
  const attachment = { path: 'example.txt', name: 'example.txt', expected_sha256: 'a'.repeat(64) };
  const canonicalPath = join(workspace, attachment.path);
  try {
    writeFileSync(canonicalPath, 'Sample attachment contents');
    mocks.state.override = realSend;
    const { response, calls } = await invoke(central, gmail.tool, { ...email, attachments: [attachment] }, {
      'files/readMode': {
        version: 1, mode: 'central',
        reads: [{ location: ['attachments', 0, 'path'], rawPath: attachment.path, canonicalPath }],
      },
    });
    expect(calls.map(call => call.handler)).toEqual([gmail.handler]);
    // The full wire response is stable across runs. The read context includes a fresh temp directory.
    results['gmail: attachment digest did not match the file'] = response;
  } finally {
    mocks.state.override = undefined;
    rmSync(workspace, { recursive: true, force: true });
  }

  mocks.services.drive.listFiles.mockRejectedValueOnce(exhaustedFailure());
  await add('drive: returned object with exhausted recovery', 'list_drive_files', { return_json: true }, { handler: 'drive.handleListDriveFiles', run: 'real' });
  mocks.services.drive.downloadFile.mockResolvedValueOnce({ success: false, error: 'Synthetic download failure' });
  await add('drive: returned JSON string', 'download_drive_file', { file_id: 'sample-id' }, { handler: 'drive.handleDownloadDriveFile', run: 'real' });
  mocks.services.drive.deleteFile.mockRejectedValueOnce(markMayHaveWritten(googleError(503, 'Sample delete uncertainty')));
  await add('drive: returned MCP text with check-first advice', 'delete_drive_file', { file_id: 'sample-id' }, { handler: 'drive.handleDeleteDriveFile', run: 'real' });

  const sheet = { spreadsheet_id: 'sample-sheet', range: 'A1', values: [['replacement']] };
  const sheetFailure = { success: false, error: 'Sample formula check detail' };
  const sheetsOverride: Override = { handler: 'sheets.handleUpdateValues', run: 'real' };
  mocks.services.sheets.updateValues.mockResolvedValueOnce({
    ...sheetFailure, errorCode: 'formula_overwrite_refused',
    retryWith: { overwrite_formulas: true }, alternatives: ['Use cells without formulas.'],
    formulaCells: [{ a1: 'Sample!A1', formula: '=1+2', proposedValue: 'replacement' }],
  });
  await add('sheets: formula overwrite refused', 'update_workspace_spreadsheet_values', sheet, sheetsOverride);
  mocks.services.sheets.updateValues.mockResolvedValueOnce({ ...sheetFailure, errorCode: 'formula_safety_unverifiable' });
  await add('sheets: formula safety unverifiable', 'update_workspace_spreadsheet_values', sheet, sheetsOverride);
  mocks.services.sheets.updateValues.mockResolvedValueOnce({
    ...sheetFailure, errorCode: 'formula_safety_unverifiable', cause: googleError(429, 'Sample pre-read quota'),
  });
  await add('sheets: formula safety unverifiable with cause', 'update_workspace_spreadsheet_values', sheet, sheetsOverride);

  for (const mode of ['new', 'overwrite']) {
    mocks.services.docs.copyTab.mockResolvedValueOnce({ success: true, data: {
      mode, documentId: 'sample-document',
      source: { path: 'Sample source', tabId: 'source-sample' },
      target: { path: 'Sample target', tabId: 'target-sample' },
      verification: {
        passed: false, mismatchCount: 2, mismatches: [{ paragraphIndex: 0, kind: 'text' }],
      },
      chipFallbacks: [{ title: 'Sample linked file' }], chipsCopied: 1,
      convertedToText: { people: 1, dates: 0 }, namedStylesCopied: 1,
      notCopied: { inlineObjectElement: 1 }, notes: ['Sample copy note'], requests: 4, rounds: 2, durationMs: 1250,
    } });
    await add(`docs: verification failed in ${mode === 'new' ? 'new' : 'existing'} tab`, 'copy_workspace_document_tab', {
      document_id: 'sample-document', source_tab_id: 'source-sample',
      ...(mode === 'new' ? { new_tab_title: 'Sample target' } : { target_tab_id: 'target-sample' }),
    }, { handler: 'docs.handleCopyDocumentTab', run: 'real' });
  }

  await add('auth: successful sign-in handoff', 'authenticate_workspace_account', { email: 'avery@example.com' }, { handler: 'account.handleAuthenticateWorkspaceAccount', run: 'real' });
  expect(mocks.services.gmail.sendEmail).not.toHaveBeenCalled();
  expect(mocks.services.drive.listFiles).toHaveBeenCalledTimes(1);
  expect(mocks.services.drive.downloadFile).toHaveBeenCalledTimes(1);
  expect(mocks.services.drive.deleteFile).toHaveBeenCalledTimes(1);
  expect(mocks.services.sheets.updateValues).toHaveBeenCalledTimes(3);
  expect(mocks.services.docs.copyTab).toHaveBeenCalledTimes(2);
  return results;
}
