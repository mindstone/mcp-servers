/**
 * Slack MCP — main behaviour test suite.
 *
 * Covers:
 * - Tool registration (count, names, annotations, descriptions, schemas)
 * - DM recipient verification (post_slack_message)
 * - User ID validation (open_slack_dm)
 * - Schema hallucination guards (additionalProperties, descriptions)
 * - Response field aliases (channel, text)
 * - include_private compatibility (new + legacy names)
 *
 * Ported from the original `resources/mcp/slack/test-mcp.test.ts`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { delay, http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { createSlackHandlers, SLACK_API_BASE } from './fixtures/slack-mock-api.js';
import { Stage0AuthRequiredSchema } from './fixtures/stage0-auth-schema.js';
import {
  createTestClient,
  createSlackConfigDir,
  type McpTestClient,
  type SlackTestConfig,
} from './fixtures/mcp-test-client.js';

const CLIENT_ENV = {
  SLACK_CLIENT_ID: 'mock-client-id',
  SLACK_CLIENT_SECRET: 'mock-client-secret',
  SLACK_TEAM_ID: 'T123',
};

const ALL_TOOLS = [
  'add_slack_bookmark',
  'add_slack_reaction',
  'add_slack_reminder',
  'archive_slack_channel',
  'authenticate_slack_workspace',
  'complete_slack_reminder',
  'compose_slack_message',
  'create_slack_channel',
  'delete_scheduled_slack_message',
  'delete_slack_message',
  'delete_slack_reminder',
  'download_slack_file',
  'get_slack_channel_history',
  'get_slack_message_by_link',
  'get_slack_saved_messages',
  'get_slack_thread_replies',
  'get_slack_unread_messages',
  'get_slack_user_profile',
  'invite_user_to_channel',
  'list_scheduled_slack_messages',
  'list_slack_bookmarks',
  'list_slack_channels',
  'list_slack_emoji',
  'list_slack_pins',
  'list_slack_reminders',
  'list_slack_users',
  'list_slack_workspaces',
  'lookup_user_by_email',
  'mark_slack_channel_as_read',
  'open_slack_dm',
  'pin_slack_message',
  'post_slack_message',
  'remove_slack_reaction',
  'reply_to_slack_thread',
  'schedule_slack_message',
  'search_slack_messages',
  'send_myself_a_note',
  'unarchive_slack_channel',
  'unpin_slack_message',
  'update_slack_message',
  'upload_slack_file',
];

const READ_ONLY_TOOLS = [
  'list_slack_workspaces',
  'search_slack_messages',
  'get_slack_saved_messages',
  'get_slack_message_by_link',
  'list_scheduled_slack_messages',
  'list_slack_channels',
  'list_slack_pins',
  'list_slack_bookmarks',
  'list_slack_reminders',
  'list_slack_emoji',
  'get_slack_channel_history',
  'get_slack_thread_replies',
  'list_slack_users',
  'get_slack_user_profile',
  'lookup_user_by_email',
  'get_slack_unread_messages',
  'download_slack_file',
];

const SENDS_VIA_RESOLVER = new Set([
  'post_slack_message', 'compose_slack_message', 'schedule_slack_message', 'upload_slack_file',
]);
const EXCEPTIONS = new Map([
  ['reply_to_slack_thread', 'Replies inside an existing thread the caller already read; it does not start a new conversation.'],
  ['add_slack_reaction', 'Adds an emoji to an existing message, without sending a message or file.'],
  ['remove_slack_reaction', 'Removes an emoji from an existing message.'],
  ['pin_slack_message', 'Pins an existing message rather than sending new content.'],
  ['unpin_slack_message', 'Unpins an existing message.'],
  ['archive_slack_channel', 'Archives a channel by exact ID without sending content.'],
  ['unarchive_slack_channel', 'Restores a channel by exact ID without sending content.'],
  ['invite_user_to_channel', 'Changes channel membership rather than sending a message or file.'],
  ['mark_slack_channel_as_read', 'Updates the read cursor without sending content.'],
  ['add_slack_bookmark', 'Adds a channel bookmark rather than a conversation message or file.'],
  ['update_slack_message', 'Edits a specific existing message in its existing conversation.'],
  ['delete_slack_message', 'Deletes a specific existing message.'],
  ['delete_scheduled_slack_message', 'Cancels an existing scheduled message without sending it.'],
  ['add_slack_reminder', 'Names the person by user ID; posts no conversation message.'],
  ['open_slack_dm', 'Opens a DM; sends no content.'],
]);

const DESTRUCTIVE_TOOLS = [
  'post_slack_message',
  'reply_to_slack_thread',
  'add_slack_reaction',
  'remove_slack_reaction',
  'create_slack_channel',
  'archive_slack_channel',
  'unarchive_slack_channel',
  'invite_user_to_channel',
  'schedule_slack_message',
  'delete_scheduled_slack_message',
  'update_slack_message',
  'delete_slack_message',
  'pin_slack_message',
  'unpin_slack_message',
  'complete_slack_reminder',
  'delete_slack_reminder',
  'add_slack_bookmark',
  'add_slack_reminder',
  'upload_slack_file',
  // Mutate Slack state — read position (mark) or open new DM channel (open).
  'mark_slack_channel_as_read',
  'open_slack_dm',
];

function writeManualTokenFile(
  cfg: SlackTestConfig,
  tokens: {
    botToken: string;
    userToken?: string;
    botUserId?: string;
    botUsername?: string;
    authedUserId?: string;
  },
): void {
  const wsDir = path.join(cfg.configPath, 'workspaces');
  fs.mkdirSync(wsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(wsDir, `${CLIENT_ENV.SLACK_TEAM_ID}.json`),
    JSON.stringify(
      {
        botToken: tokens.botToken,
        userToken: tokens.userToken,
        botUserId: tokens.botUserId ?? 'U999BOT',
        botUsername: tokens.botUsername ?? 'slack-bot',
        authedUserId: tokens.authedUserId,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

const CHANNEL_ACTIONS = ['archive', 'unarchive'] as const;
const PUBLIC_CHANNEL = { id: 'C123TEST', is_channel: true, is_mpim: false };
const PRIVATE_CHANNEL = { id: 'G123TEST', is_channel: false, is_group: true, is_mpim: false };
const PRIVATE_CHANNEL_WITH_C_ID = { id: 'C123PRIVATE', is_channel: true, is_private: true };

function observeChannelChanges(
  info: Record<string, unknown>,
  writeResponse: () => Response | Promise<Response> = () => HttpResponse.json({ ok: true }),
) {
  const calls: { method: string; args: Record<string, string>; usesUserToken: boolean }[] = [];
  mswServer.use(...(['info', ...CHANNEL_ACTIONS] as const).map(method =>
    http.post(`${SLACK_API_BASE}/conversations.${method}`, async ({ request }) => {
      calls.push({
        method,
        args: Object.fromEntries(new URLSearchParams(await request.text())),
        usesUserToken: request.headers.get('authorization') === 'Bearer xoxp-mock-user-token',
      });
      return method === 'info' ? HttpResponse.json(info) : writeResponse();
    }),
  ));
  return calls;
}

describe('Slack MCP — smoke & registration', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock-bot-token',
        userToken: 'xoxp-mock-user-token',
        botUserId: 'U999BOT',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    // setupMswServer resets handlers after each test, so re-register every time.
    mswServer.use(...createSlackHandlers());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('registers all 41 tools', async () => {
    const result = await client.client.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual(ALL_TOOLS);
  });

  describe.each(CHANNEL_ACTIONS)('%s_slack_channel', (action) => {
    const tool = `${action}_slack_channel`;
    const actionRefusals = action === 'archive' ? [
      ['already_archived', 'already archived'],
      ['cant_archive_general', 'the general channel'],
      ['cant_archive_required', 'a required channel'],
      ['restricted_action', 'workspace policy'],
    ] : [
      ['channel_frozen', 'a frozen channel'],
      ['not_archived', 'already active'],
    ];

    it.each([PUBLIC_CHANNEL, PRIVATE_CHANNEL, PRIVATE_CHANNEL_WITH_C_ID])(
      'verifies $id and calls only its own write endpoint with the same user identity',
      async (channel) => {
        const calls = observeChannelChanges({ ok: true, channel });
        const result = await client.callTool(tool, { channel: channel.id });
        expect(result.isError).toBeFalsy();
        expect(result.json).toEqual({ ok: true, channel: channel.id, is_archived: action === 'archive' });
        expect(calls).toEqual(['info', action].map(method => ({
          method, args: { channel: channel.id }, usesUserToken: true,
        })));
      },
    );

    it.each(['#general', 'general', 'D123TEST', 'C123TEST G123TEST', 'C123TEST\n'])(
      'rejects invalid ID %j without a Slack request', async (channel) => {
        const calls = observeChannelChanges({ ok: true, channel: PUBLIC_CHANNEL });
        expect((await client.callTool(tool, { channel })).isError).toBe(true);
        expect(calls).toEqual([]);
      },
    );

    it.each([
      ['group DM', PRIVATE_CHANNEL.id, { ...PRIVATE_CHANNEL, is_mpim: true }],
      ['C-prefixed group DM', PUBLIC_CHANNEL.id, { ...PUBLIC_CHANNEL, is_mpim: true }],
      ['direct message', PRIVATE_CHANNEL.id, { ...PRIVATE_CHANNEL, is_im: true }],
      ['missing MPIM flag on a group', PRIVATE_CHANNEL.id, { ...PRIVATE_CHANNEL, is_mpim: undefined }],
      ['missing MPIM flag on a G-prefixed channel', PRIVATE_CHANNEL.id, { id: PRIVATE_CHANNEL.id, is_channel: true }],
      ['malformed MPIM flag', PRIVATE_CHANNEL.id, { ...PRIVATE_CHANNEL, is_mpim: 0 }],
      ['different G-prefixed ID', PRIVATE_CHANNEL.id, { ...PRIVATE_CHANNEL, id: 'GOTHER' }],
      ['different C-prefixed ID', PUBLIC_CHANNEL.id, { ...PUBLIC_CHANNEL, id: 'COTHER' }],
      ['missing channel type', PRIVATE_CHANNEL.id, { id: PRIVATE_CHANNEL.id, is_mpim: false }],
      ['missing channel', PRIVATE_CHANNEL.id, undefined],
    ])('refuses %s after the read and before either write', async (_case, requestedChannel, channel) => {
      const calls = observeChannelChanges({ ok: true, channel });
      const result = await client.callTool(tool, { channel: requestedChannel });
      expect(calls).toEqual([{ method: 'info', args: { channel: requestedChannel }, usesUserToken: true }]);
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ ok: false, code: 'CHANNEL_LOOKUP_FAILED', next_step: 'list_slack_channels' });
    });

    it('refuses a bot-only connection without a Slack request', async () => {
      const calls = observeChannelChanges({ ok: true, channel: PUBLIC_CHANNEL });
      const botConfig = createSlackConfigDir({ tokens: null });
      writeManualTokenFile(botConfig, { botToken: 'xoxb-mock' });
      const bot = await createTestClient({ env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: botConfig.configPath } });
      try {
        const result = await bot.callTool(tool, { channel: PUBLIC_CHANNEL.id });
        expect(result.isError).toBe(true);
        expect(result.json).toMatchObject({ ok: false, next_step: 'authenticate_slack_workspace' });
        expect(calls).toEqual([]);
      } finally {
        await bot.close();
        botConfig.cleanup();
      }
    });

    it('does not write if Slack refuses the preflight read', async () => {
      const calls = observeChannelChanges({ ok: false, error: 'missing_scope', needed: 'groups:read' });
      const result = await client.callTool(tool, { channel: PRIVATE_CHANNEL.id });
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ ok: false, code: 'missing_scope', needed: 'groups:read', token_role: 'user' });
      expect(calls.map(call => call.method)).toEqual(['info']);
    });

    it('points to the user’s channel access when the preflight cannot see it', async () => {
      const calls = observeChannelChanges({ ok: false, error: 'not_in_channel' });
      const result = await client.callTool(tool, { channel: PRIVATE_CHANNEL.id });
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({
        ok: false, code: 'not_in_channel', next_step: 'list_slack_channels', token_role: 'user',
      });
      expect(calls.map(call => call.method)).toEqual(['info']);
    });

    it.each([
      ['missing_scope', { next_step: 'authenticate_slack_workspace', needed: 'groups:write' }],
      ['not_authed', { next_step: 'authenticate_slack_workspace' }],
      ['no_permission', { next_step: 'list_slack_channels', action_required: expect.stringContaining('permission to manage') }],
      ['access_denied', { next_step: 'list_slack_channels', action_required: expect.stringContaining('permission to manage') }],
      ['ekm_access_denied', { next_step: 'list_slack_channels', action_required: expect.stringContaining('workspace policy') }],
      ['invalid_arguments', { next_step: 'list_slack_channels', error: 'Slack refused the channel change.' }],
      ...actionRefusals.map(([code, reason]) => [code, {
        next_step: 'list_slack_channels', error: 'Slack refused the channel change.',
        action_required: expect.stringContaining(reason),
      }] as const),
    ])('surfaces Slack’s %s refusal for the user token', async (code, expected) => {
      const calls = observeChannelChanges({ ok: true, channel: PRIVATE_CHANNEL }, () =>
        HttpResponse.json({ ok: false, error: code, needed: code === 'missing_scope' ? 'groups:write' : undefined }));
      const result = await client.callTool(tool, { channel: PRIVATE_CHANNEL.id });
      expect(calls.map(call => call.method)).toEqual(['info', action]);
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ ok: false, code, token_role: 'user', ...expected });
    });

    it.each([
      ['server error', () => new HttpResponse(null, { status: 503 })],
      ['malformed receipt', () => HttpResponse.json({ ok: 'true' })],
      ...['fatal_error', 'internal_error', 'service_unavailable', 'request_timeout',
        action === 'archive' ? 'channel_frozen' : 'cant_archive_required', '<unknown-provider-error>',
      ].map(code => [code, () => HttpResponse.json({ ok: false, error: code })] as const),
    ])('reports an unconfirmed outcome for %s', async (outcome, response) => {
      const calls = observeChannelChanges({ ok: true, channel: PRIVATE_CHANNEL }, response);
      const result = await client.callTool(tool, { channel: PRIVATE_CHANNEL.id });
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({
        ok: false, code: 'CHANNEL_CHANGE_UNCONFIRMED', channel: PRIVATE_CHANNEL.id,
        next_step: 'list_slack_channels', action_required: expect.stringContaining(`is_archived for ${PRIVATE_CHANNEL.id}`),
      });
      expect(JSON.stringify(result.json)).not.toContain(outcome);
      expect(calls.map(call => call.method)).toEqual(['info', action]);
    });

    it('recovers the state of a timed-out write by ID without replaying it', async () => {
      let isArchived = action !== 'archive';
      const calls = observeChannelChanges({ ok: true, channel: PRIVATE_CHANNEL }, async () => {
        isArchived = action === 'archive';
        await delay(500);
        return HttpResponse.json({ ok: true });
      });
      mswServer.use(http.post(`${SLACK_API_BASE}/conversations.list`, () => HttpResponse.json({
        ok: true,
        channels: [{ ...PRIVATE_CHANNEL, name: 'project', is_archived: isArchived }],
      })));
      const timedClient = await createTestClient({ env: {
        ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath, SLACK_REQUEST_TIMEOUT_MS: '200', SLACK_MAX_RETRIES: '2',
      } });
      try {
        const result = await timedClient.callTool(tool, { channel: PRIVATE_CHANNEL.id });
        expect(result.isError).toBe(true);
        expect(result.json).toMatchObject({ code: 'CHANNEL_CHANGE_UNCONFIRMED', channel: PRIVATE_CHANNEL.id });
        const recovery = await timedClient.callTool('list_slack_channels', { types: 'public_channel,private_channel' });
        expect(recovery.json).toMatchObject({ channels: [{ id: PRIVATE_CHANNEL.id, is_archived: action === 'archive' }] });
        expect(calls.map(call => call.method)).toEqual(['info', action]);
      } finally {
        await timedClient.close();
      }
    });
  });

  it.each(['concise', 'detailed'])('shows active and archived channel IDs with the same name in %s lists', async (format) => {
    mswServer.use(http.post(`${SLACK_API_BASE}/conversations.list`, async ({ request }) => {
      const params = new URLSearchParams(await request.text());
      expect(params.get('types')).toBe('public_channel,private_channel');
      expect(params.get('exclude_archived')).toBe('false');
      const archived = params.get('cursor') === 'next-page';
      return HttpResponse.json({
        ok: true,
        channels: [{ id: archived ? PRIVATE_CHANNEL.id : PUBLIC_CHANNEL.id, name: 'project', is_archived: archived }],
        response_metadata: { next_cursor: archived ? '' : 'next-page' },
      });
    }));
    const args = { response_format: format, channel_name: 'project', types: 'public_channel,private_channel' };
    const active = await client.callTool('list_slack_channels', args);
    expect(active.json).toMatchObject({ channels: [{ id: PUBLIC_CHANNEL.id, is_archived: false }], nextCursor: 'next-page' });
    const archived = await client.callTool('list_slack_channels', { ...args, cursor: 'next-page' });
    expect(archived.json).toMatchObject({ channels: [{ id: PRIVATE_CHANNEL.id, is_archived: true }], hasMore: false });
  });

  it('advertises only the channel-history watch and returns the declared concise message ID', async () => {
    const { tools } = await client.client.listTools();
    const watches = tools.filter(tool => tool._meta?.['watch/triggers']);
    expect(watches.map(tool => tool.name)).toEqual(['get_slack_channel_history']);
    expect(watches[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const declaration = watches[0]._meta?.['watch/triggers'] as {
      version: number;
      triggers: { arguments: Record<string, unknown> }[];
    };
    expect(declaration).toMatchObject({
      version: 1, triggers: [{
        id: 'channel_message',
        arguments: { channel: '{channel}', limit: 200, response_format: 'concise' },
        items: ['messages'], id_field: ['ts_slack'],
        next: { argument: 'latest', newer: 'higher_number' },
        match: [{ field: ['text'], contains: '{keyword}' }],
      }],
    });
    const bounds: { latest: string | null; inclusive: string | null }[] = [];
    mswServer.use(http.post(`${SLACK_API_BASE}/conversations.history`, async ({ request }) => {
      const params = new URLSearchParams(await request.text());
      expect(params.get('limit')).toBe('200');
      bounds.push({ latest: params.get('latest'), inclusive: params.get('inclusive') });
      return HttpResponse.json({ ok: true, messages: [{
        ts: '1704067201.120000', text: 'Project update &amp; notes', reply_count: 2,
      }], response_metadata: { next_cursor: params.get('latest') ? '' : 'page-2' } });
    }));
    const args = { ...declaration.triggers[0].arguments, channel: 'C123TEST' };
    const result = await client.callTool(watches[0].name, args);
    expect(result.isError).toBeFalsy();
    expect(result.json).toMatchObject({ hasMore: true, messages: [{
      ts_slack: '1704067201.120000', text: expect.stringContaining('Project update &amp; notes'),
    }] });
    expect(result.json).not.toHaveProperty('messages.0.reply_count');
    // The host reads older posts by passing the last post's ID back as the declared argument; Slack's bound excludes it.
    const next = await client.callTool(watches[0].name, { ...args, latest: '1704067201.120000' });
    expect(next.json).toMatchObject({ hasMore: false });
    expect(bounds).toEqual([{ latest: null, inclusive: null }, { latest: '1704067201.120000', inclusive: null }]);
  });

  it('classifies every conversation write as resolver-protected or a justified exception', async () => {
    const { tools } = await client.client.listTools();
    const writes = tools.filter((tool) => {
      const properties = tool.inputSchema.properties ?? {};
      return ('channel' in properties || 'target' in properties || 'user' in properties)
        && !READ_ONLY_TOOLS.includes(tool.name) && tool.annotations?.readOnlyHint !== true;
    });
    for (const tool of writes) {
      expect(SENDS_VIA_RESOLVER.has(tool.name) || Boolean(EXCEPTIONS.get(tool.name)?.trim()),
        `${tool.name}: route sends through resolveSendTarget or add a justified EXCEPTIONS entry.`).toBe(true);
    }
    expect([...SENDS_VIA_RESOLVER, ...EXCEPTIONS.keys()].sort()).toEqual(writes.map((tool) => tool.name).sort());
  });

  it.each([...SENDS_VIA_RESOLVER])('%s refuses an unnamed DM before any Slack send', async (name) => {
    const writes: string[] = [];
    mswServer.use(...['chat.postMessage', 'chat.scheduleMessage', 'files.getUploadURLExternal',
      'files.completeUploadExternal'].map((method) => http.post(`${SLACK_API_BASE}/${method}`, () => {
      writes.push(method);
      return HttpResponse.json({ ok: true });
    })));
    vi.stubEnv('MCP_WORKSPACE_PATH', cfg.configPath);
    const channel = 'D999TEST';
    const text = 'Resolver registry check';
    const inputs: Record<string, Record<string, unknown>> = {
      post_slack_message: { channel, text },
      compose_slack_message: { target: channel, text },
      schedule_slack_message: { channel, text, post_at: Math.floor(Date.now() / 1000) + 3600 },
      upload_slack_file: { channel, file_path: path.join(cfg.configPath, 'config.json') },
    };
    const results = [await client.callTool(name, inputs[name])];
    if (name === 'compose_slack_message') {
      // Send calls post_slack_message; check that endpoint too, including an edited bare-D target.
      results.push(await client.callTool('post_slack_message', { channel, text }));
    }
    expect(writes).toEqual([]);
    for (const result of results) {
      expect(result.json).toMatchObject({ ok: false, next_step: 'lookup_user_by_email' });
      expect((result.json as { error: string }).error).toContain('DM NOT sent');
    }
  });

  it('every tool has a non-empty description', async () => {
    const result = await client.client.listTools();
    for (const tool of result.tools) {
      expect(tool.description, `Tool ${tool.name} should have a description`).toBeTruthy();
      expect(tool.description!.length).toBeGreaterThan(10);
    }
  });

  it('every tool declares accurate annotations', async () => {
    const result = await client.client.listTools();
    for (const tool of result.tools) {
      expect(tool.annotations, `${tool.name} should have annotations`).toBeDefined();
      // openWorldHint must be true on every tool — they all touch Slack.
      expect(tool.annotations!.openWorldHint, `${tool.name} should be openWorld`).toBe(true);
      if (READ_ONLY_TOOLS.includes(tool.name)) {
        expect(tool.annotations!.readOnlyHint, `${tool.name} should be readOnly`).toBe(true);
        expect(tool.annotations!.destructiveHint, `${tool.name} should not be destructive`).toBeFalsy();
      }
      if (DESTRUCTIVE_TOOLS.includes(tool.name)) {
        expect(tool.annotations!.destructiveHint, `${tool.name} should be destructive`).toBe(true);
        expect(tool.annotations!.readOnlyHint, `${tool.name} should not be readOnly`).toBeFalsy();
      }
    }
  });

  it('every tool has a valid object inputSchema', async () => {
    const result = await client.client.listTools();
    for (const tool of result.tools) {
      expect(tool.inputSchema, `Tool ${tool.name} should have inputSchema`).toBeDefined();
      expect(tool.inputSchema.type).toBe('object');
    }
  });
});

describe('Slack MCP — schema hallucination guards', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT' },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    mswServer.use(...createSlackHandlers());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('post_slack_message description includes parameter names channel + text', async () => {
    const tools = await client.client.listTools();
    const tool = tools.tools.find((t) => t.name === 'post_slack_message')!;
    const desc = (tool.description || '').toLowerCase();
    expect(desc).toContain('channel');
    expect(desc).toContain('text');
    // Anti-hallucination: warn against alternatives
    expect(desc).toMatch(/channel_id|message/);
  });

  it('send_myself_a_note description names text and explains the notified app DM (host-neutral)', async () => {
    const tools = await client.client.listTools();
    const tool = tools.tools.find((t) => t.name === 'send_myself_a_note')!;
    const desc = (tool.description || '').toLowerCase();
    expect(desc).toContain('notifies');
    // Host-neutral: the OSS connector must not name the host app (see host-neutrality.test.ts).
    expect(desc).toContain('from the slack app');
    expect(desc).not.toMatch(/rebel|mindstone/);
    expect(desc).toMatch(/self-dm|notes to self/);
    expect(desc).toContain('text');
    expect(desc).toMatch(/message|note|channel/);
  });

  it('reply_to_slack_thread description includes thread_ts', async () => {
    const tools = await client.client.listTools();
    const tool = tools.tools.find((t) => t.name === 'reply_to_slack_thread')!;
    const desc = (tool.description || '').toLowerCase();
    expect(desc).toContain('channel');
    expect(desc).toContain('thread_ts');
    expect(desc).toContain('text');
  });

  it('add_slack_reaction.timestamp description disambiguates from ts/thread_ts', async () => {
    const tools = await client.client.listTools();
    const tool = tools.tools.find((t) => t.name === 'add_slack_reaction')!;
    const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
      .properties;
    const desc = (props?.timestamp?.description || '').toLowerCase();
    expect(desc).toMatch(/not\s+ts\b|not\s+thread_ts/);
  });

  it('mark_slack_channel_as_read.ts description disambiguates from thread_ts/timestamp', async () => {
    const tools = await client.client.listTools();
    const tool = tools.tools.find((t) => t.name === 'mark_slack_channel_as_read')!;
    const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
      .properties;
    const desc = (props?.ts?.description || '').toLowerCase();
    expect(desc).toMatch(/not\s+thread_ts|not\s+timestamp/);
  });
});

describe('Slack MCP — DM recipient verification', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'USELF',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    mswServer.use(...createSlackHandlers());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('aborts when intended_recipient mismatches actual DM partner', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'wrong person',
      intended_recipient: 'U999WRONG',
    });
    expect(result.json).toMatchObject({ ok: false });
    const errMsg = (result.json as { error?: string }).error || '';
    expect(errMsg).toContain('RECIPIENT MISMATCH');
    // The refusal never names who the DM actually belongs to.
    expect(result.json).not.toHaveProperty('actual_recipient');
    expect(result.text).not.toContain('U123');
  });

  it('opens the DM for a person target with the sending client and posts there', async () => {
    const openAuth: Array<string | null> = [];
    const postAuth: Array<string | null> = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.open`, ({ request }) => {
        openAuth.push(request.headers.get('authorization'));
        return undefined; // falls through to the shared mock
      }),
      http.post(`${SLACK_API_BASE}/chat.postMessage`, ({ request }) => {
        postAuth.push(request.headers.get('authorization'));
        return undefined;
      }),
    );
    const result = await client.callTool('post_slack_message', {
      channel: 'U777',
      text: 'hello person',
    });
    expect(result.json).toMatchObject({ ok: true, channel: 'DU777' });
    const recipient = (result.json as { recipient?: { user_id?: string; email?: string } }).recipient;
    expect(recipient?.user_id).toBe('U777');
    expect(recipient?.email).toBe('u777@example.com');
    // The DM is opened by the same (user) client that posts, never the bot.
    expect(openAuth).toEqual(['Bearer xoxp-mock']);
    expect(postAuth).toEqual(['Bearer xoxp-mock']);
  });

  it('opens the DM for a W-prefixed (Enterprise Grid) person target', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'W888',
      text: 'hello grid person',
    });
    expect(result.json).toMatchObject({ ok: true, channel: 'DW888' });
    const recipient = (result.json as { recipient?: { user_id?: string; email?: string } }).recipient;
    expect(recipient?.user_id).toBe('W888');
    expect(recipient?.email).toBe('w888@example.com');
  });

  it('resolves an email person target to that person\'s DM', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'testuser@example.com',
      text: 'hello by email',
    });
    expect(result.json).toMatchObject({ ok: true, channel: 'D999TEST' });
    expect((result.json as { recipient?: { user_id?: string } }).recipient?.user_id).toBe('U123');
  });

  it('refuses a person target whose intended_recipient names someone else', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'U777',
      text: 'conflict',
      intended_recipient: 'U123',
    });
    expect(result.json).toMatchObject({ ok: false });
    expect((result.json as { error?: string }).error).toContain('RECIPIENT MISMATCH');
  });

  it('succeeds when intended_recipient matches', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'right person',
      intended_recipient: 'U123',
    });
    expect(result.json).toMatchObject({ ok: true });
    expect((result.json as { recipient?: { user_id?: string } }).recipient?.user_id).toBe('U123');
  });

  it('fails closed when intended_recipient is missing on a DM (message NOT sent)', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'no intent',
    });
    expect(result.json).toMatchObject({ ok: false });
    const j = result.json as { error?: string; action_required?: string; next_step?: string };
    expect(j.error).toMatch(/DM NOT sent/);
    expect(j.action_required).toMatch(/user ID or email/i);
    expect(j.next_step).toBe('lookup_user_by_email');
    // The refusal happens BEFORE chat.postMessage, so nothing is posted.
    expect(result.json).not.toHaveProperty('recipient');
  });

  it('returns posted text under `text` without a duplicate `message` field (FOX-2595)', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'C123TEST',
      text: 'normalize me',
    });
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(true);
    expect(j.text).toBe('<untrusted-content source="slack:post-message">normalize me</untrusted-content>');
    // FOX-2595: the response must expose the posted text once. Historically it
    // duplicated `text` into a `message` string, which collides with the
    // enriched-message-object semantics `message` carries on read tools.
    expect(j).not.toHaveProperty('message');
  });
});

describe('Slack MCP — authenticated user identity', () => {
  let cfg: SlackTestConfig | undefined;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (cfg) cfg.cleanup();
    cfg = undefined;
    vi.unstubAllEnvs();
  });

  it('token provider exposes persisted authedUserId', async () => {
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'UPERSISTED',
      },
    });
    const { SlackTokenProvider } = await import('../src/tokenProvider.js');
    const provider = new SlackTokenProvider(
      cfg.configPath,
      CLIENT_ENV.SLACK_TEAM_ID,
      CLIENT_ENV.SLACK_CLIENT_ID,
      CLIENT_ENV.SLACK_CLIENT_SECRET,
    );

    await expect(provider.getAuthedUserId()).resolves.toBe('UPERSISTED');
  });

  it('resolveAuthedUserId returns persisted identity before auth.test recovery', async () => {
    let authTestCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/auth.test`, () => {
        authTestCalls += 1;
        return HttpResponse.json({ ok: true, user_id: 'URECOVERED' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'UPERSISTED',
      },
    });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SLACK_CONFIG_PATH', cfg.configPath);
    vi.stubEnv('SLACK_TEAM_ID', CLIENT_ENV.SLACK_TEAM_ID);
    vi.stubEnv('SLACK_CLIENT_ID', CLIENT_ENV.SLACK_CLIENT_ID);
    vi.stubEnv('SLACK_CLIENT_SECRET', CLIENT_ENV.SLACK_CLIENT_SECRET);

    const { resolveAuthedUserId } = await import('../src/helpers.js');

    await expect(resolveAuthedUserId()).resolves.toBe('UPERSISTED');
    expect(authTestCalls).toBe(0);
  });

  it('resolveAuthedUserId recovers via auth.test when persisted identity is absent (not cached across calls)', async () => {
    let authTestCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/auth.test`, () => {
        authTestCalls += 1;
        return HttpResponse.json({ ok: true, user_id: 'URECOVERED' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({ tokens: null });
    writeManualTokenFile(cfg, {
      botToken: 'xoxb-mock',
      userToken: 'xoxp-mock',
      botUserId: 'U999BOT',
    });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SLACK_CONFIG_PATH', cfg.configPath);
    vi.stubEnv('SLACK_TEAM_ID', CLIENT_ENV.SLACK_TEAM_ID);
    vi.stubEnv('SLACK_CLIENT_ID', CLIENT_ENV.SLACK_CLIENT_ID);
    vi.stubEnv('SLACK_CLIENT_SECRET', CLIENT_ENV.SLACK_CLIENT_SECRET);

    const { resolveAuthedUserId } = await import('../src/helpers.js');

    // Recovery is intentionally NOT cached at module scope (avoids going stale on
    // re-auth as a different identity) — each call re-queries the current user token.
    await expect(resolveAuthedUserId()).resolves.toBe('URECOVERED');
    await expect(resolveAuthedUserId()).resolves.toBe('URECOVERED');
    expect(authTestCalls).toBe(2);
  });

  it('resolveAuthedUserId returns undefined when persisted and recovered identity are both absent', async () => {
    cfg = createSlackConfigDir({ tokens: null });
    writeManualTokenFile(cfg, {
      botToken: 'xoxb-mock',
      botUserId: 'U999BOT',
    });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SLACK_CONFIG_PATH', cfg.configPath);
    vi.stubEnv('SLACK_TEAM_ID', CLIENT_ENV.SLACK_TEAM_ID);
    vi.stubEnv('SLACK_CLIENT_ID', CLIENT_ENV.SLACK_CLIENT_ID);
    vi.stubEnv('SLACK_CLIENT_SECRET', CLIENT_ENV.SLACK_CLIENT_SECRET);

    const { resolveAuthedUserId } = await import('../src/helpers.js');

    await expect(resolveAuthedUserId()).resolves.toBeUndefined();
  });
});

describe('Slack MCP — send_myself_a_note', () => {
  let client: McpTestClient | undefined;
  let cfg: SlackTestConfig | undefined;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
    client = undefined;
    cfg = undefined;
    vi.unstubAllEnvs();
  });

  it('sends with the bot token directly to the authed user and never calls conversations.open', async () => {
    const postCalls: Array<{ auth: string | null; channel: string | null; text: string | null }> = [];
    let openCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
        const body = await request.text();
        const params = new URLSearchParams(body);
        postCalls.push({
          auth: request.headers.get('authorization'),
          channel: params.get('channel'),
          text: params.get('text'),
        });
        return HttpResponse.json({
          ok: true,
          channel: params.get('channel'),
          ts: '1704067200.123456',
          message: { text: params.get('text'), ts: '1704067200.123456' },
        });
      }),
      http.post(`${SLACK_API_BASE}/conversations.open`, () => {
        openCalls += 1;
        return HttpResponse.json({ ok: true, channel: { id: 'D999TEST', is_im: true } });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-self-note-bot',
        userToken: 'xoxp-self-note-user',
        botUserId: 'U999BOT',
        authedUserId: 'USELFNOTE',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('send_myself_a_note', { text: 'remember this' });

    expect(result.json).toMatchObject({
      ok: true,
      channel: 'USELFNOTE',
      ts_slack: '1704067200.123456',
      ts_iso: '2024-01-01T00:00:00.123Z',
    });
    expect(postCalls).toEqual([
      {
        auth: 'Bearer xoxb-self-note-bot',
        channel: 'USELFNOTE',
        text: 'remember this',
      },
    ]);
    expect(openCalls).toBe(0);
  });

  it('returns reconnect guidance when no bot client is configured', async () => {
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: '' },
    });

    const result = await client.callTool('send_myself_a_note', { text: 'remember this' });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'authenticate_slack_workspace',
    });
  });

  it('lets thrown bot-token auth errors surface as auth_required', async () => {
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-expired-bot',
        userToken: 'xoxp-user',
        botUserId: 'U999BOT',
        authedUserId: 'USELFNOTE',
        botRefreshToken: 'xoxe-1-bot-refresh',
        botExpiresAt: Date.now() - 60_000,
      },
    });
    client = await createTestClient({
      env: {
        ...CLIENT_ENV,
        SLACK_DISABLE_REFRESH: '1',
        SLACK_CONFIG_PATH: cfg.configPath,
      },
    });

    const result = await client.callTool('send_myself_a_note', { text: 'remember this' });
    const j = result.json as Record<string, unknown>;

    expect(j.status).toBe('auth_required');
    expect(j.setupToolName).toBe('authenticate_slack_workspace');
    const parsed = Stage0AuthRequiredSchema.safeParse(j);
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues, null, 2)).toBe(
      true,
    );
  });

  it('returns reconnect guidance when authed user identity cannot be determined', async () => {
    cfg = createSlackConfigDir({ tokens: null });
    writeManualTokenFile(cfg, {
      botToken: 'xoxb-self-note-bot',
      botUserId: 'U999BOT',
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('send_myself_a_note', { text: 'remember this' });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'authenticate_slack_workspace',
    });
  });
});

describe('Slack MCP — self-DM send guards', () => {
  let client: McpTestClient | undefined;
  let cfg: SlackTestConfig | undefined;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
    client = undefined;
    cfg = undefined;
    vi.unstubAllEnvs();
  });

  it('blocks post_slack_message self-DMs before chat.postMessage is called', async () => {
    let postCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.postMessage`, () => {
        postCalls += 1;
        return HttpResponse.json({ ok: true, channel: 'D999TEST', ts: '1704067200.123456' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'U123',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'silent self note',
      intended_recipient: 'U123',
    });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'send_myself_a_note',
      actual_recipient: 'U123',
    });
    expect(((result.json as { error?: string }).error || '')).toContain('Self-DM');
    expect(postCalls).toBe(0);
  });

  it('blocks any DM with no intended_recipient before chat.postMessage (fail-closed, incl. the self-DM silent trigger)', async () => {
    // A DM without intended_recipient is now refused up front (fail-closed),
    // so it never reaches chat.postMessage — this also covers the common
    // self-DM silent trigger, which previously slipped through to the
    // self-DM-specific redirect. The safety-critical guarantee (NOT sent) holds.
    let postCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.postMessage`, () => {
        postCalls += 1;
        return HttpResponse.json({ ok: true, channel: 'D999TEST', ts: '1704067200.123456' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'U123',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'silent self note',
    });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'lookup_user_by_email',
    });
    expect(((result.json as { error?: string }).error || '')).toMatch(/DM NOT sent/);
    expect(postCalls).toBe(0);
  });

  it('keeps non-self DMs sending with matching intended_recipient', async () => {
    let postCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
        postCalls += 1;
        const params = new URLSearchParams(await request.text());
        return HttpResponse.json({
          ok: true,
          channel: params.get('channel'),
          ts: '1704067200.123456',
          message: { text: params.get('text'), ts: '1704067200.123456' },
        });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'USELF',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'real dm',
      intended_recipient: 'U123',
    });

    expect(result.json).toMatchObject({ ok: true, channel: 'D999TEST' });
    expect((result.json as { recipient?: { user_id?: string } }).recipient?.user_id).toBe('U123');
    expect(postCalls).toBe(1);
  });

  it('keeps RECIPIENT MISMATCH ahead of the self-DM redirect', async () => {
    let postCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.postMessage`, () => {
        postCalls += 1;
        return HttpResponse.json({ ok: true, channel: 'D999TEST', ts: '1704067200.123456' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'U123',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('post_slack_message', {
      channel: 'D999TEST',
      text: 'wrong person',
      intended_recipient: 'U999WRONG',
    });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'lookup_user_by_email',
    });
    expect(((result.json as { error?: string }).error || '')).toContain('RECIPIENT MISMATCH');
    expect(postCalls).toBe(0);
  });

  it('fails closed on DM sends when authed user identity cannot be determined', async () => {
    let postCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/auth.test`, () => HttpResponse.json({ ok: true })),
      http.post(`${SLACK_API_BASE}/users.info`, () =>
        HttpResponse.json({
          ok: true,
          user: {
            id: 'U456',
            name: 'otheruser',
            real_name: 'Other User',
            profile: { display_name: 'Other' },
          },
        }),
      ),
      http.post(`${SLACK_API_BASE}/chat.postMessage`, () => {
        postCalls += 1;
        return HttpResponse.json({ ok: true, channel: 'D999TEST', ts: '1704067200.123456' });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({ tokens: null });
    writeManualTokenFile(cfg, {
      botToken: 'xoxb-mock',
      userToken: 'xoxp-mock',
      botUserId: 'U999BOT',
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('post_slack_message', {
      channel: 'U456',
      text: 'identity unknown',
    });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'authenticate_slack_workspace',
    });
    expect(postCalls).toBe(0);
  });

  it('blocks scheduled self-DMs before chat.scheduleMessage is called', async () => {
    let scheduleCalls = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.scheduleMessage`, () => {
        scheduleCalls += 1;
        return HttpResponse.json({
          ok: true,
          channel: 'D999TEST',
          scheduled_message_id: 'Q1234ABCD',
        });
      }),
      ...createSlackHandlers(),
    );
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'U123',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const result = await client.callTool('schedule_slack_message', {
      channel: 'U123',
      text: 'later silent note',
      post_at: Math.floor(Date.now() / 1000) + 3600,
    });

    expect(result.json).toMatchObject({
      ok: false,
      next_step: 'send_myself_a_note',
      actual_recipient: 'U123',
    });
    expect(((result.json as { action_required?: string }).action_required || '')).toContain(
      'Scheduled self-notes are not supported yet',
    );
    expect(scheduleCalls).toBe(0);
  });
});

describe('Slack MCP — schedule names the DM recipient', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;
  let scheduleChannels: string[];

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: {
        botToken: 'xoxb-mock',
        userToken: 'xoxp-mock',
        botUserId: 'U999BOT',
        authedUserId: 'USELF',
      },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    scheduleChannels = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/chat.scheduleMessage`, async ({ request }) => {
        const channel = new URLSearchParams(await request.text()).get('channel') ?? '';
        scheduleChannels.push(channel);
        return HttpResponse.json({ ok: true, channel, scheduled_message_id: 'Q1234ABCD', post_at: 1 });
      }),
      ...createSlackHandlers(),
    );
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  const postAt = () => Math.floor(Date.now() / 1000) + 3600;

  it('schedule refuses a bare DM channel before scheduling anything', async () => {
    const result = await client.callTool('schedule_slack_message', {
      channel: 'D999TEST',
      text: 'later',
      post_at: postAt(),
    });
    expect(result.json).toMatchObject({ ok: false, next_step: 'lookup_user_by_email' });
    expect(scheduleChannels).toEqual([]);
  });

  it('schedule accepts a DM channel whose intended_recipient matches', async () => {
    const result = await client.callTool('schedule_slack_message', {
      channel: 'D999TEST',
      text: 'later',
      post_at: postAt(),
      intended_recipient: 'U123',
    });
    expect(result.json).toMatchObject({ ok: true });
    expect(scheduleChannels).toEqual(['D999TEST']);
  });

  it('schedule refuses a DM channel that belongs to someone else, without naming them', async () => {
    const result = await client.callTool('schedule_slack_message', {
      channel: 'D999TEST',
      text: 'later',
      post_at: postAt(),
      intended_recipient: 'U777',
    });
    expect(result.json).toMatchObject({ ok: false });
    expect((result.json as { error?: string }).error).toContain('RECIPIENT MISMATCH');
    expect(result.text).not.toContain('U123');
    expect(scheduleChannels).toEqual([]);
  });

  it('schedule opens the DM for a person target', async () => {
    const result = await client.callTool('schedule_slack_message', {
      channel: 'U777',
      text: 'later',
      post_at: postAt(),
    });
    expect(result.json).toMatchObject({ ok: true });
    expect(scheduleChannels).toEqual(['DU777']);
  });
});

describe('Slack MCP — open_slack_dm validation', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT' },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    mswServer.use(...createSlackHandlers());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('rejects plain name strings', async () => {
    const result = await client.callTool('open_slack_dm', { user: 'alice' });
    expect(result.json).toMatchObject({ ok: false });
    const j = result.json as { error?: string; next_step?: string };
    expect(j.error).toContain('requires a Slack User ID');
    expect(j.next_step).toBe('lookup_user_by_email');
  });

  it('accepts U-prefixed user ID', async () => {
    const result = await client.callTool('open_slack_dm', { user: 'U123' });
    expect(result.json).toMatchObject({ ok: true });
    expect((result.json as { channel?: string }).channel).toBe('D999TEST');
  });

  it('accepts <@U123> mention format', async () => {
    const result = await client.callTool('open_slack_dm', { user: '<@U123>' });
    expect(result.json).toMatchObject({ ok: true });
  });
});

describe('Slack MCP — include_private compatibility', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  afterEach(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('mark_slack_channel_as_read accepts new name, legacy name, both, and rejects conflict', async () => {
    mswServer.use(...createSlackHandlers());
    cfg = createSlackConfigDir({
      tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT' },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });

    const cases = [
      { args: { channel: 'D999TEST', ts: '1704067200.123456', include_private: true }, ok: true },
      { args: { channel: 'D999TEST', ts: '1704067200.123456', includePrivate: true }, ok: true },
      {
        args: { channel: 'D999TEST', ts: '1704067200.123456', include_private: true, includePrivate: true },
        ok: true,
      },
      {
        args: { channel: 'D999TEST', ts: '1704067200.123456', include_private: false, includePrivate: true },
        ok: false,
      },
    ];

    for (const c of cases) {
      const result = await client.callTool('mark_slack_channel_as_read', c.args);
      expect((result.json as { ok?: boolean }).ok, `${JSON.stringify(c.args)} expected ok=${c.ok}`).toBe(c.ok);
    }
  });
});

describe('Slack MCP — recovery guidance contract', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    cfg = createSlackConfigDir(); // No tokens written
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath },
    });
  });

  beforeEach(() => {
    mswServer.use(...createSlackHandlers());
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('list_slack_workspaces returns workspaces with action_required when no tokens', async () => {
    // workspace exists in config.json but no token file → should return connected:false with guidance
    const result = await client.callTool('list_slack_workspaces', {});
    const j = result.json as { ok?: boolean; connected?: boolean; action_required?: string; next_step?: string };
    expect(j.ok).toBe(true);
    expect(j.connected).toBe(false);
    expect(j.action_required).toBeTruthy();
    expect(j.next_step).toBe('authenticate_slack_workspace');
  });

  it('post_slack_message without tokens returns recovery-guidance error', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'C123TEST',
      text: 'hi',
    });
    const j = result.json as { ok?: boolean; action_required?: string; next_step?: string };
    expect(j.ok).toBe(false);
    expect(j.action_required).toBeTruthy();
    expect(j.next_step).toBe('authenticate_slack_workspace');
  });
});
