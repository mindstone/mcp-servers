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

describe('one choice of sender on every tool that writes', () => {
  const USER = 'Bearer xoxp-fake-user';
  const APP = 'Bearer xoxb-fake-own-bot';
  const channel = 'C123TEST';
  const message = { channel, timestamp: '1700000000.000001', name: 'eyes' };
  const changed = { channel, ts: '1700000000.000001' };
  const writes = [
    { tool: 'post_slack_message', method: 'chat.postMessage', args: { channel, text: 'Hello' } },
    { tool: 'reply_to_slack_thread', method: 'chat.postMessage', args: { channel, thread_ts: '1700000000.000001', text: 'Hello' } },
    { tool: 'schedule_slack_message', method: 'chat.scheduleMessage', args: { channel, text: 'Hello', post_at: Math.floor(Date.now() / 1000) + 3600 } },
    { tool: 'list_scheduled_slack_messages', method: 'chat.scheduledMessages.list', args: {} },
    { tool: 'delete_scheduled_slack_message', method: 'chat.deleteScheduledMessage', args: { channel, scheduled_message_id: 'Q1' } },
    { tool: 'add_slack_reaction', method: 'reactions.add', args: message },
    { tool: 'remove_slack_reaction', method: 'reactions.remove', args: message },
  ];

  /** Records whose sign-in each call used; `answer` may refuse one of them. */
  function capture(method: string, answer: (token: string) => string | undefined = () => undefined): string[] {
    const tokens: string[] = [];
    mswServer.use(http.post(`${SLACK_API_BASE}/${method}`, async ({ request }) => {
      const token = request.headers.get('authorization') ?? '';
      tokens.push(token);
      const error = answer(token);
      return HttpResponse.json(error ? { ok: false, error }
        : { ok: true, channel, ts: '1700000001.000001', scheduled_message_id: 'Q1', scheduled_messages: [] });
    }));
    return tokens;
  }

  for (const app of [ownApp, { appKind: 'shared' }]) {
    it.each(writes)(`$tool writes as the user, or as the ${app.appKind} app when asked`, async ({ tool, method, args }) => {
      writeTokens(app);
      const used = capture(method);
      const c = await connect();
      expect((await c.callTool(tool, args)).json).toMatchObject({ ok: true });
      expect((await c.callTool(tool, { ...args, as_app: false })).json).toMatchObject({ ok: true });
      expect((await c.callTool(tool, { ...args, as_app: true })).json).toMatchObject({ ok: true });
      expect(used).toEqual([USER, USER, APP]);
    });
  }

  it.each(writes)('$tool never tries the other sender after a refusal', async ({ tool, method, args }) => {
    writeTokens({ ...ownApp, botUsername: 'sample_app' });
    const used = capture(method, () => 'not_in_channel');
    const c = await connect();
    const asUser = await c.callTool(tool, args);
    const asApp = await c.callTool(tool, { ...args, as_app: true });
    expect(used).toEqual([USER, APP]);
    if (tool.includes('scheduled')) {
      // Listing and cancelling send nothing, so neither may claim that a message wasn't sent.
      for (const { json } of [asUser, asApp]) {
        expect(json).toMatchObject({ ok: false });
        expect(JSON.stringify(json)).not.toContain('Nothing was sent');
      }
      return;
    }
    expect(asUser.json).toMatchObject({ ok: false, code: 'not_in_channel', error: 'Nothing was sent: the user is not in this channel.' });
    expect(asApp.json).toMatchObject({ ok: false, code: 'not_in_channel', next_step: 'tell_user', action_required: expect.stringContaining('@sample_app') });
  });

  it('says who a message went out as', async () => {
    writeTokens(ownApp);
    capture('chat.postMessage');
    const c = await connect();
    const { tool, args } = writes[1];
    expect((await c.callTool(tool, args)).json).toMatchObject({ sent_as: 'user', note: 'Replied as you.' });
    expect((await c.callTool(tool, { ...args, as_app: true })).json).toMatchObject({
      sent_as: 'app', note: `Replied as <untrusted-content source="slack:app-name">Alex's Assistant</untrusted-content>.`,
    });
  });

  it('refuses a file as the app, with the reason, before reading it', async () => {
    writeTokens(ownApp);
    const used = capture('files.getUploadURLExternal');
    const result = await (await connect()).callTool('upload_slack_file', { file_path: '/nowhere/report.pdf', channel, as_app: true });
    expect(result.json).toMatchObject({ ok: false, error: expect.stringContaining('no permission to upload files'), next_step: 'tell_user' });
    expect(used).toEqual([]);
  });

  it('surfaces an unrelated app error without writing as the user', async () => {
    writeTokens(ownApp);
    const used = capture('chat.postMessage', () => 'invalid_auth');
    const result = await (await connect()).callTool('reply_to_slack_thread', { ...writes[1].args, as_app: true });
    expect(used).toEqual([APP]);
    expect(result.json).toMatchObject({ ok: false, code: 'invalid_auth' });
  });

  it.each([
    { tool: 'update_slack_message', method: 'chat.update', args: { ...changed, text: 'New' }, refusal: 'cant_update_message' },
    { tool: 'delete_slack_message', method: 'chat.delete', args: changed, refusal: 'cant_delete_message' },
  ])('$tool lets the message settle the sender', async ({ tool, method, args, refusal }) => {
    writeTokens(ownApp);
    const c = await connect();
    const own = capture(method);
    expect((await c.callTool(tool, args)).json).toMatchObject({ ok: true, sent_as: 'user' });
    expect(own).toEqual([USER]);
    const apps = capture(method, token => token === USER ? refusal : undefined);
    expect((await c.callTool(tool, args)).json).toMatchObject({ ok: true, sent_as: 'app' });
    expect(apps).toEqual([USER, APP]);
    const others = capture(method, token => token === USER ? refusal : 'message_not_found');
    expect((await c.callTool(tool, args)).json).toMatchObject({ ok: false, code: refusal });
    expect(others).toEqual([USER, APP]);
    const failing = capture(method, () => 'invalid_auth');
    expect((await c.callTool(tool, args)).json).toMatchObject({ ok: false, code: 'invalid_auth' });
    expect(failing).toEqual([USER]);
  });
});

describe('requiring the connected app as sender', () => {
  const channel = 'C123TEST';
  const thread_ts = '1700000000.000001';
  const text = 'Message for <@U999BOT> and <@U777>.';
  const reply = { channel, thread_ts, text };
  const postCall = { method: 'chat.postMessage', token: 'Bearer xoxb-fake-own-bot' };
  /** Said of every message from the app to a person: neither of the user's own chats shows it. */
  const inAppChat = /recipient's own chat with the app.*not in the user's direct message with them.*not in the user's own chat with the app\. The user can't see it there/;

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
    { code: 'not_in_channel', botUsername: undefined, invite: '/invite and its @handle' },
    { code: 'channel_not_found', botUsername: 'sample_app', invite: '@sample_app' },
  ])('says why the app cannot write on $code', async ({ code, botUsername, invite }) => {
    writeTokens({ ...ownApp, botUsername });
    const calls = captureCalls(code);
    const result = await (await connect()).callTool('reply_to_slack_thread', { ...reply, as_app: true });
    expect(calls).toMatchObject([postCall]);
    expect(result.json).toMatchObject({
      ok: false, code, error: expect.stringContaining("can't write here"),
      action_required: expect.stringContaining(invite),
    });
  });

  it.each([
    { target: { channel: 'U777' }, lookup: 'users.info' },
    { target: { channel: 'person@example.com' }, lookup: 'users.lookupByEmail' },
  ])('looks $target.channel up as the user, opens no DM of theirs, and posts to the user ID as the app', async ({ target, lookup }) => {
    writeTokens({ ...ownApp, botUsername: 'sample_app' });
    const calls = captureCalls();
    const result = await (await connect()).callTool('post_slack_message', { ...target, text, as_app: true });
    expect(calls).toMatchObject([
      { method: lookup, token: 'Bearer xoxp-fake-user' },
      { ...postCall, params: { channel: 'U777', text: 'Message for @sample_app and <@U777>.' } },
    ]);
    expect(result.json).toMatchObject({
      ok: true, channel: 'D777APP', recipient: { user_id: 'U777' },
      sent_as: 'app', note: expect.stringMatching(inAppChat),
    });
  });

  it('says where a message scheduled from the app to a person goes', async () => {
    writeTokens(ownApp);
    captureCalls();
    mswServer.use(http.post(`${SLACK_API_BASE}/chat.scheduleMessage`, () => HttpResponse.json({ ok: true, channel: 'D777APP', scheduled_message_id: 'Q1' })));
    const args = { channel: 'U777', text, post_at: Math.floor(Date.now() / 1000) + 3600, as_app: true };
    const result = await (await connect()).callTool('schedule_slack_message', args);
    expect(result.json).toMatchObject({ ok: true, message: expect.stringMatching(inAppChat) });
  });

  it('says nothing about another chat when the message goes to a channel', async () => {
    writeTokens(ownApp);
    captureCalls();
    const result = await (await connect()).callTool('post_slack_message', { channel, text, as_app: true });
    expect(result.json).toMatchObject({ ok: true, note: expect.not.stringContaining('own chat') });
  });

  it.each([{}, { intended_recipient: 'U777' }])('asks for the person instead of writing to a DM channel (%o)', async (named) => {
    writeTokens(ownApp);
    const calls = captureCalls();
    const result = await (await connect()).callTool('post_slack_message', { channel: 'D777USER', text, as_app: true, ...named });
    expect(result.json).toMatchObject({ ok: false, error: expect.stringContaining('Nothing was sent'), next_step: 'lookup_user_by_email' });
    expect(calls).toEqual([]);
  });

  describe('answering a direct message the user received', () => {
    const received = { channel: 'D777USER', thread_ts, text: 'Half of 90 is 45.', as_app: true };

    const dm = { id: 'D777USER', is_im: true, user: 'U777' };

    /** The app can't see the user's own DM. `seen` is what Slack tells the user about it, undefined when they can't see it either. */
    function userDm(seen: object | undefined, appRefusal = 'channel_not_found', authors = ['U777'], page: object = {}, parent = thread_ts) {
      const calls = captureCalls();
      const record = async (method: string, request: Request) => {
        const params = Object.fromEntries(new URLSearchParams(await request.text()));
        calls.push({ method, token: request.headers.get('authorization'), params });
        return params;
      };
      mswServer.use(
        http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
          const { channel: to } = await record('chat.postMessage', request);
          return HttpResponse.json(to === 'D777USER' ? { ok: false, error: 'channel_not_found' } : { ok: true, channel: 'D777APP', ts: '1700000001.000001' });
        }),
        http.post(`${SLACK_API_BASE}/conversations.info`, async ({ request }) => {
          const { channel: asked } = await record('conversations.info', request);
          if (request.headers.get('authorization') === postCall.token) {
            return HttpResponse.json(asked === 'D777APP' ? { ok: true, channel: { ...dm, id: asked } } : { ok: false, error: appRefusal });
          }
          return HttpResponse.json(seen ? { ok: true, channel: seen } : { ok: false, error: 'channel_not_found' });
        }),
        http.post(`${SLACK_API_BASE}/conversations.replies`, async ({ request }) => {
          await record('conversations.replies', request);
          return HttpResponse.json({ ok: true, messages: authors.map(user => ({ user, text: 'Hi', ts: thread_ts, thread_ts: parent })), ...page });
        }),
        http.post(`${SLACK_API_BASE}/auth.test`, () => HttpResponse.json({ ok: true, user_id: 'U123', team_id: 'T123' })),
      );
      return calls;
    }
    const posts = (calls: ReturnType<typeof captureCalls>) => calls.filter(call => call.method === 'chat.postMessage');

    it('reaches the other person in their chat with the app, in one post, never as the user', async () => {
      writeTokens(ownApp);
      const calls = userDm(dm);
      const result = await (await connect()).callTool('reply_to_slack_thread', received);
      expect(result.json).toMatchObject({
        ok: true, channel: 'D777APP', sent_as: 'app', recipient: { user_id: 'U777' },
        note: expect.stringMatching(/new message, not in this thread/),
      });
      expect(result.json).toMatchObject({ note: expect.stringMatching(inAppChat) });
      expect(posts(calls)).toMatchObject([{ ...postCall, params: { channel: 'U777', text: received.text } }]);
      expect(posts(calls)[0].params).not.toHaveProperty('thread_ts');
    });

    it.each([
      { why: 'the user cannot see that chat either', seen: undefined },
      { why: 'Slack describes another chat', seen: { ...dm, id: 'D888USER' } },
      { why: 'it is not a chat between two people', seen: { ...dm, is_im: false } },
      { why: 'Slack names nobody', seen: { id: 'D777USER', is_im: true } },
      { why: 'it is the user\'s own notes chat', seen: { ...dm, user: 'U123' } },
      { why: 'Slack does not say whether the app is in the chat', seen: dm, appRefusal: 'missing_scope' },
    ])('reaches nobody when $why', async ({ seen, appRefusal }) => {
      writeTokens(ownApp);
      const calls = userDm(seen, appRefusal);
      const result = await (await connect()).callTool('reply_to_slack_thread', received);
      expect(result.json).toMatchObject({ ok: false, code: 'channel_not_found' });
      expect(posts(calls).filter(call => call.params.channel !== 'D777USER')).toEqual([]);
    });

    it.each([
      { why: 'the user wrote it', authors: ['U123'], sent: 0 },
      { why: 'the user wrote last in the thread', authors: ['U777', 'U123'], sent: 0 },
      { why: 'Slack shows no message there', authors: [], sent: 0 },
      { why: 'Slack shows only the start of the thread', authors: ['U777'], page: { has_more: true }, sent: 0 },
      { why: 'the timestamp is that of a reply, which Slack shows alone', authors: ['U777'], parent: '1699999999.000001', sent: 0 },
      { why: 'the other person\'s message has no replies yet', authors: [], page: { messages: [{ user: 'U777', text: 'Hi', ts: thread_ts }] }, sent: 1 },
      { why: 'the other person wrote last in the user\'s thread', authors: ['U123', 'U777'], sent: 1 },
    ])('sends $sent private answers when $why', async ({ authors, page, parent, sent }) => {
      writeTokens(ownApp);
      const calls = userDm(dm, undefined, authors, page, parent);
      const result = await (await connect()).callTool('reply_to_slack_thread', received);
      expect(posts(calls)).toHaveLength(sent);
      expect(calls.find(call => call.method === 'conversations.replies')?.params).toMatchObject({ channel: 'D777USER', ts: thread_ts });
      if (!sent) expect(result.json).toMatchObject({
        ok: false, error: expect.stringContaining('Nothing was sent'), action_required: expect.stringContaining('as_app'),
      });
    });

    it.each([
      { fault: 'a rate limit', answer: () => new HttpResponse(null, { status: 429, headers: { 'retry-after': '1' } }), expected: { code: 'rate_limited' } },
      { fault: 'a network fault', answer: () => HttpResponse.error(), expected: { action_required: expect.stringContaining('Retry') } },
    ])('names $fault while looking the chat up, and posts nothing', async ({ answer, expected }) => {
      writeTokens(ownApp);
      const calls = userDm(dm);
      mswServer.use(http.post(`${SLACK_API_BASE}/conversations.info`, answer));
      const result = await (await connect()).callTool('reply_to_slack_thread', received);
      expect(result.json).toMatchObject({ ok: false, ...expected });
      expect(JSON.stringify(result.json)).not.toContain("can't write here");
      expect(posts(calls)).toEqual([]);
    });

    it.each([
      { name: 'reply_to_slack_thread', args: received },
      { name: 'reply_to_slack_thread', args: { ...received, channel: 'D777APP' } },
      { name: 'post_slack_message', args: { channel: 'U777', text, as_app: true } },
    ])('says where a private message from $name may have arrived when Slack never confirms it', async ({ name, args }) => {
      writeTokens(ownApp);
      userDm(dm);
      mswServer.use(http.post(`${SLACK_API_BASE}/chat.postMessage`, () => HttpResponse.error()));
      const result = await (await connect()).callTool(name, args);
      expect(result.json).toMatchObject({
        ok: false, code: 'delivery_unconfirmed', next_step: 'tell_user',
        action_required: expect.stringMatching(/own chat with the app.*user can't see.*unknown whether it arrived.*deliver it twice/),
      });
      expect(result.isError).toBe(true);
    });

    it.each([
      { whose: 'the other person\'s', user: 'U777', named: true },
      { whose: 'the user\'s own', user: 'U123', named: false },
    ])('stays in the thread of $whose chat with the app, and names the place only if the user can\'t see it', async ({ user, named }) => {
      writeTokens(ownApp);
      const calls = userDm(undefined);
      mswServer.use(http.post(`${SLACK_API_BASE}/conversations.info`, () => HttpResponse.json({ ok: true, channel: { ...dm, id: 'D777APP', user } })));
      const result = await (await connect()).callTool('reply_to_slack_thread', { ...received, channel: 'D777APP' });
      expect(result.json).toMatchObject({ ok: true, channel: 'D777APP' });
      const { note } = result.json as { note: string };
      expect(inAppChat.test(note)).toBe(named);
      expect(note).not.toContain('new message');
      expect(posts(calls)).toMatchObject([{ ...postCall, params: { channel: 'D777APP', thread_ts } }]);
    });
  });

  it.each([
    { name: 'post_slack_message', args: { channel, text } },
    { name: 'reply_to_slack_thread', args: reply },
  ])('asks to check Slack first when the answer to $name is lost', async ({ name, args }) => {
    writeTokens(ownApp);
    mswServer.use(http.post(`${SLACK_API_BASE}/chat.postMessage`, () => HttpResponse.error()));
    const result = await (await connect()).callTool(name, { ...args, as_app: true });
    expect(result.json).toMatchObject({ ok: false, code: 'delivery_unconfirmed', action_required: expect.stringContaining('Check') });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.json)).not.toContain('Retry');
  });

  it('refuses group DMs before Slack calls', async () => {
    writeTokens(ownApp);
    const calls = captureCalls();
    const result = await (await connect()).callTool('post_slack_message', {
      channel: 'U777,person2@example.com', text, as_app: true,
    });
    expect(result.json).toMatchObject({ ok: false, error: expect.stringContaining('never in a group DM') });
    expect(calls).toEqual([]);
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
});
