import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { createSlackHandlers, SLACK_API_BASE } from './fixtures/slack-mock-api.js';
import { createSlackConfigDir, createTestClient, type McpTestClient, type SlackTestConfig } from './fixtures/mcp-test-client.js';
import { SlackTokenProvider } from '../src/tokenProvider.js';

const ownApp = { appKind: 'own', appId: 'A123', clientId: 'own-id', clientSecret: 'fake-own-secret', appName: "Alex's Assistant" };
let cfg: SlackTestConfig;
let client: McpTestClient | undefined;

function writeTokens(fields: Record<string, unknown>): void {
  fs.writeFileSync(path.join(cfg.configPath, 'workspaces/T123.json'), JSON.stringify({
    botToken: 'xoxb-fake-own-bot', userToken: 'xoxp-fake-user', botUserId: 'U999BOT', ...fields,
  }), { mode: 0o600 });
}

beforeEach(() => {
  cfg = createSlackConfigDir();
  fs.mkdirSync(path.join(cfg.configPath, 'workspaces'), { recursive: true });
  mswServer.use(...createSlackHandlers());
});
afterEach(async () => {
  if (client) await client.close();
  client = undefined;
  cfg.cleanup();
  vi.unstubAllEnvs();
});

async function connect(): Promise<McpTestClient> {
  client = await createTestClient({ env: { SLACK_CONFIG_PATH: cfg.configPath, SLACK_TEAM_ID: 'T123', SLACK_MAX_RETRIES: '0' } });
  return client;
}

describe('workspace OAuth refresh credentials', () => {
  it('uses file credentials for bot and user refresh, preserving metadata and file permissions', async () => {
    writeTokens({ ...ownApp, botRefreshToken: 'fake-br', botExpiresAt: 1, userRefreshToken: 'fake-ur', userExpiresAt: 1 });
    const seen: URLSearchParams[] = [];
    mswServer.use(http.post(`${SLACK_API_BASE}/oauth.v2.access`, async ({ request }) => {
      seen.push(new URLSearchParams(await request.text()));
      return HttpResponse.json({ ok: true, access_token: `fake-token-${seen.length}`, refresh_token: `fake-refresh-${seen.length}`, expires_in: 3600 });
    }));
    const provider = new SlackTokenProvider(cfg.configPath, 'T123', 'shared-id', 'fake-shared-secret');
    await provider.getBotToken();
    await provider.getUserToken();
    expect(seen).toHaveLength(2);
    for (const params of seen) {
      expect(params.get('client_id')).toBe(ownApp.clientId);
      expect(params.get('client_secret')).toBe(ownApp.clientSecret);
    }
    expect(await provider.loadTokens()).toMatchObject(ownApp);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(cfg.configPath, 'workspaces/T123.json')).mode & 0o777).toBe(0o600);
  });

  it('uses host credentials for a legacy rotating token', async () => {
    writeTokens({ botRefreshToken: 'fake-br', botExpiresAt: 1 });
    let params: URLSearchParams | undefined;
    mswServer.use(http.post(`${SLACK_API_BASE}/oauth.v2.access`, async ({ request }) => {
      params = new URLSearchParams(await request.text());
      return HttpResponse.json({ ok: true, access_token: 'fake-new', refresh_token: 'fake-new-refresh', expires_in: 3600 });
    }));
    await new SlackTokenProvider(cfg.configPath, 'T123', 'shared-id', 'fake-shared-secret').getBotToken();
    expect(params?.get('client_id')).toBe('shared-id');
    expect(params?.get('client_secret')).toBe('fake-shared-secret');
  });

  it('refuses an incomplete own-app pair instead of using another app', async () => {
    writeTokens({ appKind: 'own', clientId: 'own-id', botRefreshToken: 'fake-br', botExpiresAt: 1 });
    await expect(new SlackTokenProvider(cfg.configPath, 'T123', 'shared-id', 'fake-shared-secret').getBotToken())
      .rejects.toMatchObject({ code: 'REFRESH_NO_CLIENT_CREDENTIALS' });
  });
});

describe('thread reply identity', () => {
  const args = { channel: 'C123TEST', thread_ts: '1700000000.000001', text: 'A reply' };

  function capturePosts(error?: string, userError?: string): string[] {
    const tokens: string[] = [];
    mswServer.use(http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
      const params = new URLSearchParams(await request.text());
      const token = request.headers.get('authorization')?.replace(/^Bearer /i, '') ?? params.get('token') ?? '';
      tokens.push(token);
      if (error && token === 'xoxb-fake-own-bot') return HttpResponse.json({ ok: false, error });
      if (userError && token === 'xoxp-fake-user') return HttpResponse.json({ ok: false, error: userError });
      return HttpResponse.json({ ok: true, channel: args.channel, ts: '1700000001.000001' });
    }));
    return tokens;
  }

  it('posts own-app replies with the bot and describes that identity', async () => {
    writeTokens(ownApp);
    const posts = capturePosts();
    const c = await connect();
    const result = await c.callTool('reply_to_slack_thread', args);
    expect(result.json).toMatchObject({ ok: true });
    expect(posts).toEqual(['xoxb-fake-own-bot']);
    expect((result.json as { note: string }).note).toContain("Alex's Assistant");
    expect((await c.client.listTools()).tools.find(t => t.name === 'reply_to_slack_thread')?.description).toContain('app');
  });

  it.each(['shared', undefined])('posts %s app replies with the user', async appKind => {
    writeTokens({ appKind });
    const posts = capturePosts();
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(result.json).toMatchObject({ ok: true, note: 'Replied as you — you can edit this message in Slack.' });
    expect(posts).toEqual(['xoxp-fake-user']);
  });

  it('falls back only when the bot is not in the channel and explains how to invite it by its handle', async () => {
    writeTokens({ ...ownApp, botUsername: 'alexs_assistant' });
    const posts = capturePosts('not_in_channel');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(posts).toEqual(['xoxb-fake-own-bot', 'xoxp-fake-user']);
    expect(result.json).toMatchObject({ ok: true });
    expect((result.json as { note: string }).note).toContain("Posted as you because Alex's Assistant isn't in this channel; invite it with /invite @alexs_assistant");
  });

  it('asks to invite the app when it has no handle to name', async () => {
    writeTokens(ownApp);
    capturePosts('not_in_channel');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect((result.json as { note: string }).note).toContain("Posted as you because Alex's Assistant isn't in this channel; invite the app to this channel");
  });

  it('names both senders when neither the app nor the person is in the channel', async () => {
    writeTokens({ ...ownApp, botUsername: 'alexs_assistant' });
    const posts = capturePosts('not_in_channel', 'not_in_channel');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(posts).toEqual(['xoxb-fake-own-bot', 'xoxp-fake-user']);
    expect(result.json).toMatchObject({
      ok: false,
      code: 'not_in_channel',
      error: `Not sent: neither <untrusted-content source="slack:reply-note">Alex's Assistant</untrusted-content> nor you are in this channel.`,
      action_required: '<untrusted-content source="slack:reply-note">Ask the person to join the channel, or to have someone in it add the app with /invite @alexs_assistant.</untrusted-content>',
      next_step: 'invite_app_to_channel',
    });
  });

  it('surfaces any other error from the fallback post unchanged', async () => {
    writeTokens(ownApp);
    const posts = capturePosts('not_in_channel', 'is_archived');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(posts).toEqual(['xoxb-fake-own-bot', 'xoxp-fake-user']);
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({ ok: false, code: 'is_archived', error: 'Slack API error: is_archived' });
  });

  it('explains why the reply was not sent when the bot cannot find the channel', async () => {
    writeTokens({ ...ownApp, botUsername: 'alexs_assistant' });
    const posts = capturePosts('channel_not_found');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(posts).toEqual(['xoxb-fake-own-bot']);
    expect(result.json).toMatchObject({
      ok: false,
      code: 'channel_not_found',
      error: `Not sent: <untrusted-content source="slack:reply-note">Alex's Assistant</untrusted-content> isn't in this channel or can't see it.`,
      action_required: '<untrusted-content source="slack:reply-note">In a private channel, ask the person to add it with /invite @alexs_assistant. In a DM, or if they\'d rather, ask whether to post it as them instead, as a new message and not in the thread.</untrusted-content>',
      next_step: 'invite_app_to_channel',
    });
  });

  it('surfaces an unrelated bot error without posting as the user', async () => {
    writeTokens(ownApp);
    const posts = capturePosts('invalid_auth');
    const result = await (await connect()).callTool('reply_to_slack_thread', args);
    expect(posts).toEqual(['xoxb-fake-own-bot']);
    expect(result.json).toMatchObject({ ok: false, code: 'invalid_auth', error: 'Slack API error: invalid_auth' });
  });
});

describe('requiring the connected app as sender', () => {
  const channel = 'C123TEST';
  const thread_ts = '1700000000.000001';
  const text = 'Message for <@U999BOT> and <@U777>.';
  const reply = { channel, thread_ts, text };
  const postCall = { method: 'chat.postMessage', token: 'Bearer xoxb-fake-own-bot' };

  function captureCalls(postError?: string) {
    const calls: { method: string; token: string | null; params: Record<string, string> }[] = [];
    const user = { id: 'U777', real_name: 'Sample Person', profile: { email: 'person@example.com' } };
    mswServer.use(...[
      'chat.postMessage', 'users.info', 'users.lookupByEmail', 'conversations.open',
    ].map(method => http.post(`${SLACK_API_BASE}/${method}`, async ({ request }) => {
      const params = Object.fromEntries(new URLSearchParams(await request.text()));
      calls.push({ method, token: request.headers.get('authorization'), params });
      if (method === 'chat.postMessage') return HttpResponse.json(postError
        ? { ok: false, error: postError }
        : { ok: true, channel: params.channel === 'U777' ? 'D777APP' : params.channel, ts: '1700000001.000001' });
      if (method === 'conversations.open') return HttpResponse.json({ ok: true, channel: { id: 'D777USER', is_im: true } });
      return HttpResponse.json({ ok: true, user });
    })));
    return calls;
  }

  it('replies as the bot and rewrites its own mention', async () => {
    writeTokens({ ...ownApp, botUsername: 'sample_app' });
    const calls = captureCalls();
    const result = await (await connect()).callTool('reply_to_slack_thread', { ...reply, as_app: true });
    expect(result.json).toMatchObject({ ok: true });
    expect(calls).toMatchObject([{ ...postCall, params: { channel, thread_ts, text: 'Message for @sample_app and <@U777>.' } }]);
  });

  it.each([
    { code: 'not_in_channel', botUsername: 'sample_app', invite: '/invite @sample_app' },
    { code: 'not_in_channel', botUsername: undefined, invite: '/invite followed by the app’s @handle' },
    { code: 'channel_not_found', botUsername: 'sample_app', invite: '/invite @sample_app' },
  ])('refuses app-only replies on $code and offers an app DM', async ({ code, botUsername, invite }) => {
    writeTokens({ ...ownApp, botUsername });
    const calls = captureCalls(code);
    const result = await (await connect()).callTool('reply_to_slack_thread', { ...reply, as_app: true });
    expect(calls).toMatchObject([postCall]);
    expect(result.json).toMatchObject({
      ok: false, code, error: expect.stringContaining("isn't in this channel"),
      action_required: expect.stringContaining(invite),
    });
    expect(JSON.stringify(result.json)).toContain('post_slack_message with as_app: true');
  });

  it.each([
    { name: 'reply_to_slack_thread', args: reply },
    { name: 'post_slack_message', args: { channel: 'U777', text } },
  ])('refuses $name as a shared app before a lookup or post', async ({ name, args }) => {
    writeTokens({ appKind: 'shared' });
    const calls = captureCalls();
    const result = await (await connect()).callTool(name, { ...args, as_app: true });
    expect(result.json).toMatchObject({ ok: false, error: expect.stringContaining('requires your own Slack app') });
    expect(calls).toEqual([]);
  });

  it.each([
    { target: { channel: 'U777' }, lookup: 'users.info' },
    { target: { channel: 'person@example.com' }, lookup: 'users.lookupByEmail' },
    { target: { channel: 'D777USER', intended_recipient: 'U777' }, lookup: 'users.info' },
  ])('verifies $target.channel as the user and posts to the user ID as the app', async ({ target, lookup }) => {
    writeTokens({ ...ownApp, botUsername: 'sample_app' });
    const calls = captureCalls();
    const result = await (await connect()).callTool('post_slack_message', { ...target, text, as_app: true });
    expect(calls).toMatchObject([
      { method: lookup, token: 'Bearer xoxp-fake-user' },
      { method: 'conversations.open', token: 'Bearer xoxp-fake-user', params: { users: 'U777' } },
      { ...postCall, params: { channel: 'U777', text: 'Message for @sample_app and <@U777>.' } },
    ]);
    expect(result.json).toMatchObject({
      ok: true, channel: 'D777APP', recipient: { user_id: 'U777' },
      note: `<untrusted-content source="slack:post-note">Posted as Alex's Assistant.</untrusted-content>`,
    });
  });

  it('refuses an unnamed DM as before', async () => {
    writeTokens(ownApp);
    const calls = captureCalls();
    const c = await connect();
    const args = { channel: 'D777USER', text };
    const ordinary = await c.callTool('post_slack_message', args);
    expect(await c.callTool('post_slack_message', { ...args, as_app: true })).toEqual(ordinary);
    expect(ordinary.json).toMatchObject({ ok: false, next_step: 'lookup_user_by_email' });
    expect(calls).toEqual([]);
  });

  it('refuses group DMs before Slack calls', async () => {
    writeTokens(ownApp);
    const calls = captureCalls();
    const result = await (await connect()).callTool('post_slack_message', {
      channel: 'U777,person2@example.com', text, as_app: true,
    });
    expect(result.json).toMatchObject({ ok: false, error: 'The Slack app cannot send group DMs.' });
    expect(calls).toEqual([]);
  });

  it('returns the channel error from the bot and does not send as the user', async () => {
    writeTokens(ownApp);
    const calls = captureCalls('not_in_channel');
    const result = await (await connect()).callTool('post_slack_message', { channel, text, as_app: true });
    expect(calls).toMatchObject([{ ...postCall, params: { channel } }]);
    expect(result.json).toMatchObject({ ok: false, code: 'not_in_channel', error: 'Slack API error: not_in_channel' });
  });

  it.each([
    { name: 'post_slack_message', args: { channel, text } },
    { name: 'reply_to_slack_thread', args: reply },
  ])('refuses a conflicting expected_user_id in $name', async ({ name, args }) => {
    writeTokens({ appKind: 'shared' });
    const calls = captureCalls();
    const result = await (await connect()).callTool(name, { ...args, as_app: true, expected_user_id: 'U123' });
    expect(result.json).toMatchObject({ ok: false, code: 'sender_is_app', status: 'not_executed' });
    expect(calls).toEqual([]);
  });

  it.each([
    { name: 'post_slack_message', args: { channel, text }, token: 'Bearer xoxp-fake-user' },
    { name: 'reply_to_slack_thread', args: reply, token: 'Bearer xoxb-fake-own-bot' },
  ])('keeps the existing sender and response in $name when as_app is omitted or false', async ({ name, args, token }) => {
    writeTokens(ownApp);
    const calls = captureCalls();
    const c = await connect();
    const ordinary = await c.callTool(name, args);
    expect(await c.callTool(name, { ...args, as_app: false })).toEqual(ordinary);
    expect(ordinary.json).toMatchObject({ ok: true });
    expect(calls).toMatchObject([{ method: 'chat.postMessage', token }, { method: 'chat.postMessage', token }]);
    expect(calls[0]).toEqual(calls[1]);
  });
});
