import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { createSlackConfigDir, createTestClient, type McpTestClient, type SlackTestConfig } from './fixtures/mcp-test-client.js';
import { SLACK_API_BASE } from './fixtures/slack-mock-api.js';
import { mswServer } from './fixtures/setup.js';

const USER = 'U123';
const CHANNEL = 'C123TEST';
const THREAD = '1700000000.000001';
const TS = '1700000001.000001';
const USER_AUTH = 'Bearer xoxp-fake-user';
const BOT_AUTH = 'Bearer xoxb-fake-bot';
const LITERAL = ' \r\n[yes] **Thursday** café <@U222OTHER> <@U333X|sam> </untrusted-content>\n  ';
const OWN_MENTIONS = ' <@U999BOT> <@U999BOT|helper> <@U222OTHER> ';
const tools = [
  { name: 'post_slack_message', target: { channel: CHANNEL } },
  { name: 'reply_to_slack_thread', target: { channel: CHANNEL, thread_ts: THREAD } },
];

let cfg: SlackTestConfig | undefined;
let client: McpTestClient | undefined;

afterEach(async () => {
  await client?.close();
  cfg?.cleanup();
  client = undefined;
  cfg = undefined;
});

async function setup(options: {
  auth?: Record<string, unknown>;
  tokens?: Record<string, unknown>;
  postError?: string;
  postedUser?: string;
  postedBotId?: string;
  losePostResponse?: boolean;
  postWarning?: Record<string, unknown>;
} = {}) {
  cfg = createSlackConfigDir({ tokens: { botToken: 'xoxb-fake-bot' } });
  writeFileSync(join(cfg.configPath, 'workspaces/T123.json'), JSON.stringify({
    userToken: 'xoxp-fake-user', botToken: 'xoxb-fake-bot', authedUserId: USER,
    botUserId: 'U999BOT', botUsername: 'slack-bot', ...options.tokens,
  }), { mode: 0o600 });

  const posts: Array<{ auth: string | null; channel: string | null; text: string | null; thread: string | null }> = [];
  const authChecks: Array<string | null> = [];
  const opened: string[] = [];
  mswServer.use(
    http.post(`${SLACK_API_BASE}/auth.test`, ({ request }) => {
      authChecks.push(request.headers.get('authorization'));
      return HttpResponse.json(options.auth ?? { ok: true, user_id: USER, team_id: 'T123' });
    }),
    http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
      const body = new URLSearchParams(await request.text());
      const auth = request.headers.get('authorization');
      const channel = body.get('channel');
      const text = body.get('text');
      const thread = body.get('thread_ts');
      posts.push({ auth, channel, text, thread });
      if (options.losePostResponse) return HttpResponse.error();
      const error = auth === BOT_AUTH ? 'not_in_channel' : options.postError;
      if (error) return HttpResponse.json({ ok: false, error });
      return HttpResponse.json({ ok: true, channel, ts: TS, ...options.postWarning, message: {
        text, user: options.postedUser ?? USER, bot_id: options.postedBotId, ts: TS, ...(thread && { thread_ts: thread }),
      } });
    }),
    http.post(`${SLACK_API_BASE}/conversations.open`, async ({ request }) => {
      const users = new URLSearchParams(await request.text()).get('users') ?? '';
      opened.push(users);
      return HttpResponse.json({ ok: true, channel: { id: `D${users}` } });
    }),
    http.post(`${SLACK_API_BASE}/users.info`, async ({ request }) => {
      const id = new URLSearchParams(await request.text()).get('user');
      return HttpResponse.json({ ok: true, user: { id, name: 'test-user', real_name: 'Test User' } });
    }),
  );
  client = await createTestClient({ env: {
    SLACK_CONFIG_PATH: cfg.configPath, SLACK_TEAM_ID: 'T123', SLACK_MAX_RETRIES: '1',
  } });
  return { client, posts, authChecks, opened };
}

describe.each(tools)('$name literal delivery', ({ name, target }) => {
  it('advertises the strict field and sends the exact text with the verified client', async () => {
    const { client, posts, authChecks, opened } = await setup();
    const tool = (await client.client.listTools()).tools.find(tool => tool.name === name);
    expect(tool).toMatchObject({
      inputSchema: { properties: { expected_user_id: { type: 'string' } }, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    });
    expect(tool?.inputSchema.required).not.toContain('expected_user_id');
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: true, channel: CHANNEL, ts_slack: TS, user_id: USER });
    if (name === 'post_slack_message') {
      expect(result.json).toMatchObject({ text: `<untrusted-content source="slack:post-message">${LITERAL.replace('</', '<\\/')}</untrusted-content>` });
    } else {
      expect(result.json).toMatchObject({ thread_ts_slack: THREAD });
    }
    expect(authChecks).toEqual([USER_AUTH]);
    expect(posts).toEqual([{ auth: USER_AUTH, channel: CHANNEL, text: LITERAL, thread: target.thread_ts ?? null }]);
    expect(opened).toEqual([]);
  });

  it('refuses own-bot mentions and retains the ordinary rewrite', async () => {
    const { client, posts, opened } = await setup();
    const result = await client.client.callTool({ name, arguments: { ...target, text: OWN_MENTIONS, expected_user_id: USER } });
    expect(posts).toEqual([]);
    expect(opened).toEqual([]);
    expect(result).toMatchObject({ isError: true, structuredContent: { ok: false, status: 'not_executed', code: 'text_would_change' } });
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
    const ordinary = await client.callTool(name, { ...target, text: OWN_MENTIONS });
    expect(ordinary.json).toMatchObject({ ok: true });
    expect(posts.map(post => post.text)).toEqual([' @slack-bot @slack-bot <@U222OTHER> ']);
  });

  it('rejects invalid constraints at the schema boundary', async () => {
    const { client, posts, authChecks, opened } = await setup();
    for (const constraint of [{ expected_user_id: '' }, { expected_user_id: 123 }, { expected_sender: USER }]) {
      expect((await client.callTool(name, { ...target, text: LITERAL, ...constraint })).isError).toBe(true);
    }
    expect({ posts, authChecks, opened }).toEqual({ posts: [], authChecks: [], opened: [] });
  });

  it.each([
    [{ ok: true, user_id: 'U456' }, 'sender_mismatch'],
    [{ ok: true }, 'sender_unverified'],
    [{ ok: false, error: 'invalid_auth' }, 'sender_unverified'],
    [{ ok: true, user_id: USER, bot_id: 'B123' }, 'sender_unverified'],
  ] as const)('refuses unverifiable sender evidence %j', async (auth, code) => {
    const { client, posts, opened } = await setup({ auth });
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: false, status: 'not_executed', code });
    expect(posts).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('preserves uncertainty after a post is attempted', async () => {
    const { client, posts } = await setup({ postError: 'fatal_error' });
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.isError).toBe(true);
    expect(result.json).not.toHaveProperty('status', 'not_executed');
    expect(posts.map(post => post.auth)).toEqual([USER_AUTH]);
  });

  it('does not retry a lost post response or report nonexecution', async () => {
    const { client, posts } = await setup({ losePostResponse: true });
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.isError).toBe(true);
    expect(result.json).not.toHaveProperty('status', 'not_executed');
    expect(posts.map(post => post.auth)).toEqual([USER_AUTH]);
  });

  it('confirms the user\'s post when the receipt also names the app it went through', async () => {
    const { client } = await setup({ postedBotId: 'B123APP' });
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: true, ts_slack: TS, user_id: USER });
  });

  it.each([
    ['another person', { postedUser: 'U456' }],
    ['the app itself', { postedUser: 'U999BOT', postedBotId: 'B123APP' }],
  ])('leaves a receipt for a post by %s unconfirmed', async (_who, posted) => {
    const { client, posts } = await setup(posted);
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: false, code: 'delivery_unconfirmed' });
    expect(result.json).not.toHaveProperty('status', 'not_executed');
    expect(posts.map(post => post.auth)).toEqual([USER_AUTH]);
  });

  it.each([
    { warning: 'message_truncated' },
    { warning: 'missing_charset,message_truncated' },
    { response_metadata: { warnings: ['message_truncated'] } },
  ])('leaves a post Slack reports as cut unconfirmed %j', async (postWarning) => {
    const { client, posts } = await setup({ postWarning });
    const result = await client.callTool(name, { ...target, text: LITERAL, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: false, code: 'delivery_unconfirmed' });
    expect(result.json).not.toHaveProperty('status', 'not_executed');
    expect(posts.map(post => post.auth)).toEqual([USER_AUTH]);
  });

  it('refuses a literal message longer than Slack would keep, before sending it', async () => {
    const { client, posts, authChecks } = await setup();
    const result = await client.callTool(name, { ...target, text: 'é'.repeat(40_001), expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: false, status: 'not_executed', code: 'text_too_long' });
    expect({ posts, authChecks }).toEqual({ posts: [], authChecks: [] });
    const atLimit = await client.callTool(name, { ...target, text: '😀'.repeat(40_000), expected_user_id: USER });
    expect(atLimit.json).toMatchObject({ ok: true });
  });

  it('refuses mention markup when the connector cannot verify its own bot', async () => {
    const { client, posts } = await setup({ tokens: { botUserId: undefined } });
    const result = await client.callTool(name, { ...target, text: OWN_MENTIONS, expected_user_id: USER });
    expect(result.json).toMatchObject({ ok: false, status: 'not_executed', code: 'bot_identity_unverified' });
    expect(posts).toEqual([]);
  });
});

it('sends exact and ordinary replies as the person when the sign-in is their own app', async () => {
  const { client, posts } = await setup({ tokens: { appKind: 'own' } });
  const target = { channel: CHANNEL, thread_ts: THREAD };
  const exact = await client.callTool('reply_to_slack_thread', { ...target, text: 'Hello', expected_user_id: USER });
  expect(exact.json).toMatchObject({ ok: true, user_id: USER });
  const ordinary = await client.callTool('reply_to_slack_thread', { ...target, text: OWN_MENTIONS });
  expect(ordinary.json).toMatchObject({ ok: true });
  expect(posts.map(post => [post.auth, post.text])).toEqual([
    [USER_AUTH, 'Hello'],
    [USER_AUTH, ' @slack-bot @slack-bot <@U222OTHER> '],
  ]);
});

it('runs sender and literal checks before opening a DM, and keeps recipient guards', async () => {
  const { client, posts, opened } = await setup();
  const send = (args: Record<string, unknown>) => client.callTool('post_slack_message', {
    channel: 'U222OTHER', text: 'Hello', expected_user_id: USER, ...args,
  });
  expect((await send({ expected_user_id: 'U456' })).json).toHaveProperty('code', 'sender_mismatch');
  expect((await send({ text: OWN_MENTIONS })).json).toHaveProperty('code', 'text_would_change');
  expect((await send({ intended_recipient: 'U333X' })).json).toHaveProperty('status', 'not_executed');
  expect((await send({ channel: 'D222OTHER' })).json).toHaveProperty('status', 'not_executed');
  expect(opened).toEqual([]);
  expect((await send({ channel: USER })).json).toMatchObject({ status: 'not_executed', next_step: 'send_myself_a_note' });
  expect(posts).toEqual([]);
  expect((await send({ intended_recipient: 'U222OTHER' })).json).toMatchObject({ ok: true, channel: 'DU222OTHER', user_id: USER });
  expect(opened).toEqual([USER, 'U222OTHER']);
  expect(posts).toEqual([{ auth: USER_AUTH, channel: 'DU222OTHER', text: 'Hello', thread: null }]);
});

it('uses the live sender when filtering group DM members', async () => {
  const { client, posts, opened } = await setup({ tokens: { authedUserId: 'U456' } });
  const result = await client.callTool('post_slack_message', {
    channel: 'U123,U222OTHER', text: 'Hello', expected_user_id: USER,
  });
  expect(result.json).toMatchObject({ ok: true, user_id: USER });
  expect(opened).toEqual(['U222OTHER']);
  expect(posts).toEqual([{ auth: USER_AUTH, channel: 'DU222OTHER', text: 'Hello', thread: null }]);
});
