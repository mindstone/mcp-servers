/**
 * Group DMs: a send target that lists several people (comma-separated user
 * IDs, mentions or emails) opens ONE Slack group DM with all of them and
 * sends there, through the same resolver every send tool uses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { createSlackHandlers, SLACK_API_BASE } from './fixtures/slack-mock-api.js';
import { createTestClient, createSlackConfigDir, type McpTestClient, type SlackTestConfig } from './fixtures/mcp-test-client.js';

const CLIENT_ENV = {
  SLACK_CLIENT_ID: 'mock-client-id',
  SLACK_CLIENT_SECRET: 'mock-client-secret',
  SLACK_TEAM_ID: 'T123',
};

type Recipient = { user_id: string; email?: string };

describe('Slack MCP — group DMs', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;
  let opened: Array<{ users: string | null; auth: string | null }>;
  let posted: Array<{ channel: string; auth: string | null }>;
  let scheduled: string[];
  let looked: string[];

  beforeAll(async () => {
    cfg = createSlackConfigDir({
      tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT', authedUserId: 'USELF' },
    });
    client = await createTestClient({ env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath } });
  });

  beforeEach(() => {
    opened = [];
    posted = [];
    scheduled = [];
    looked = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.open`, async ({ request }) => {
        const users = new URLSearchParams(await request.text()).get('users');
        opened.push({ users, auth: request.headers.get('authorization') });
        const many = (users ?? '').includes(',');
        return HttpResponse.json({
          ok: true,
          channel: many ? { id: 'GMPIM1', is_mpim: true } : { id: `D${users}`, is_im: true },
        });
      }),
      http.post(`${SLACK_API_BASE}/chat.postMessage`, async ({ request }) => {
        const params = new URLSearchParams(await request.text());
        const channel = params.get('channel') ?? '';
        posted.push({ channel, auth: request.headers.get('authorization') });
        return HttpResponse.json({ ok: true, channel, ts: '1700000000.000100', message: { text: params.get('text') } });
      }),
      http.post(`${SLACK_API_BASE}/chat.scheduleMessage`, async ({ request }) => {
        const channel = new URLSearchParams(await request.text()).get('channel') ?? '';
        scheduled.push(channel);
        return HttpResponse.json({ ok: true, channel, scheduled_message_id: 'Q1', post_at: 1 });
      }),
      http.post(`${SLACK_API_BASE}/users.info`, async ({ request }) => {
        const id = new URLSearchParams(await request.clone().text()).get('user');
        looked.push(id ?? '');
        if (id === 'UGONE') return HttpResponse.json({ ok: false, error: 'user_not_found' });
        return undefined; // the shared mock answers everyone else
      }),
      ...createSlackHandlers(),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('opens one group DM with everyone listed and posts once, as the person', async () => {
    const result = await client.callTool('post_slack_message', { channel: 'U777, U888,testuser@example.com', text: 'Hello all' });
    expect(result.json).toMatchObject({ ok: true, channel: 'GMPIM1' });
    expect(opened).toEqual([{ users: 'U777,U888,U123', auth: 'Bearer xoxp-mock' }]);
    expect(posted).toEqual([{ channel: 'GMPIM1', auth: 'Bearer xoxp-mock' }]);
    const j = result.json as { recipients?: Recipient[]; recipient?: unknown; note?: string };
    expect(j.recipients?.map((r) => r.user_id)).toEqual(['U777', 'U888', 'U123']);
    expect(j.recipient).toBeUndefined();
    expect(j.note).toContain('one group DM with 3 people');
  });

  it('leaves out the sender and repeats', async () => {
    const result = await client.callTool('post_slack_message', { channel: 'USELF,U777,<@U777>,U888', text: 'Hi' });
    expect(result.json).toMatchObject({ ok: true });
    expect(opened.map((o) => o.users)).toEqual(['U777,U888']);
  });

  it('is an ordinary DM when only one other person is left', async () => {
    const result = await client.callTool('post_slack_message', { channel: 'USELF,U777', text: 'Hi' });
    expect(result.json).toMatchObject({ ok: true, channel: 'DU777' });
    expect((result.json as { recipient?: Recipient }).recipient?.user_id).toBe('U777');
    expect(opened.map((o) => o.users)).toEqual(['U777']);
  });

  it('sends nothing when any one person cannot be found', async () => {
    const result = await client.callTool('post_slack_message', { channel: 'U777,UGONE', text: 'Hi' });
    expect(result.json).toMatchObject({ ok: false, next_step: 'lookup_user_by_email' });
    expect(opened).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('refuses a group whose intended_recipient names different people', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'U777,U888',
      text: 'Hi',
      intended_recipient: 'U777,U999',
    });
    expect((result.json as { error?: string }).error).toContain('RECIPIENT MISMATCH');
    expect(posted).toEqual([]);
  });

  it('accepts a group whose intended_recipient names the same people in any order', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'U777,U888',
      text: 'Hi',
      intended_recipient: 'U888, U777',
    });
    expect(result.json).toMatchObject({ ok: true, channel: 'GMPIM1' });
  });

  it('says plainly when more people are named than a Slack group DM holds, and sends nothing', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `U70${i}`).join(',');
    const result = await client.callTool('post_slack_message', { channel: nine, text: 'Hi' });
    expect(result.json).toMatchObject({ ok: false, next_step: 'list_slack_channels' });
    expect((result.json as { error?: string }).error).toContain('at most 8 people besides you');
    expect(opened).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('does not read a list with a non-person part as a group', async () => {
    await client.callTool('post_slack_message', { channel: 'U777,#general', text: 'Hi' });
    expect(opened).toEqual([]);
  });

  it('names one person once however they are written (ID, mention, email)', async () => {
    const result = await client.callTool('post_slack_message', { channel: 'U777,U123,<@U123>,testuser@example.com', text: 'Hi' });
    expect(result.json).toMatchObject({ ok: true, channel: 'GMPIM1' });
    expect(opened.map((o) => o.users)).toEqual(['U777,U123']);
  });

  it('accepts a list intended_recipient that, like the list, comes down to one person', async () => {
    const result = await client.callTool('post_slack_message', {
      channel: 'U777,<@U777>',
      text: 'Hi',
      intended_recipient: 'USELF,U777',
    });
    expect(result.json).toMatchObject({ ok: true, channel: 'DU777' });
    expect(posted.map((p) => p.channel)).toEqual(['DU777']);
  });

  it('refuses before looking anyone up when too many are named even if one is the sender', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `U70${i}`).join(',');
    const result = await client.callTool('post_slack_message', { channel: ten, text: 'Hi' });
    expect((result.json as { error?: string }).error).toContain('and 10 were named');
    expect(looked).toEqual([]);
  });

  it('counts a person named by ID and by mention once toward the limit', async () => {
    const five = Array.from({ length: 5 }, (_, i) => `U70${i},<@U70${i}>`).join(',');
    const result = await client.callTool('post_slack_message', { channel: five, text: 'Hi' });
    expect(result.json).toMatchObject({ ok: true, channel: 'GMPIM1' });
    expect(opened.map((o) => o.users)).toEqual(['U700,U701,U702,U703,U704']);
  });

  it('uploads a file into the group DM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-upload-'));
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, 'notes');
    vi.stubEnv('MCP_WORKSPACE_PATH', dir);
    let completedChannel: string | null = null;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/files.getUploadURLExternal`, () =>
        HttpResponse.json({ ok: true, upload_url: 'https://files.slack.com/upload/v1/G1', file_id: 'FG1' })),
      http.post('https://files.slack.com/upload/v1/:uploadId', () => HttpResponse.text('OK')),
      http.post(`${SLACK_API_BASE}/files.completeUploadExternal`, async ({ request }) => {
        completedChannel = new URLSearchParams(await request.text()).get('channel_id');
        return HttpResponse.json({ ok: true, files: [{ id: 'FG1', name: 'notes.txt' }] });
      }),
    );
    try {
      const result = await client.callTool('upload_slack_file', { file_path: file, channel: 'U777,U888' });
      expect(result.json).toMatchObject({ ok: true, channel: 'GMPIM1' });
      expect(opened.map((o) => o.users)).toEqual(['U777,U888']);
      expect(completedChannel).toBe('GMPIM1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schedules into the group DM', async () => {
    const result = await client.callTool('schedule_slack_message', {
      channel: 'U777,U888',
      text: 'Later',
      post_at: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(result.json).toMatchObject({ ok: true });
    expect(scheduled).toEqual(['GMPIM1']);
  });

  it('compose binds a group draft to everyone\'s user IDs and labels it with their names', async () => {
    const result = await client.client.callTool({
      name: 'compose_slack_message',
      arguments: { target: 'U777,U888', text: 'Draft' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      target: 'U777,U888',
      text: 'Draft',
      recipient_label: '<untrusted-content source="slack:user-profile">Person U777, Person U888</untrusted-content>',
    });
    const ui = (result._meta as { ui: { viewSummary: string } }).ui;
    expect(ui.viewSummary).toBe('Slack message draft to the group DM with U777,U888.');
    expect(posted).toEqual([]);
  });
});

describe('Slack MCP — group DMs without a known sender', () => {
  let client: McpTestClient;
  let cfg: SlackTestConfig;

  beforeAll(async () => {
    // An empty authedUserId stands for a saved sign-in that never recorded who the person is.
    cfg = createSlackConfigDir({ tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT', authedUserId: '' } });
    client = await createTestClient({ env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath } });
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('opens nothing when it cannot tell who the sender is', async () => {
    const opened: string[] = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/auth.test`, () => HttpResponse.json({ ok: false, error: 'invalid_auth' })),
      http.post(`${SLACK_API_BASE}/conversations.open`, () => {
        opened.push('open');
        return HttpResponse.json({ ok: true, channel: { id: 'GMPIM1' } });
      }),
      ...createSlackHandlers(),
    );
    const result = await client.callTool('post_slack_message', { channel: 'U777,U888', text: 'Hi' });
    expect(result.json).toMatchObject({ ok: false, next_step: 'authenticate_slack_workspace' });
    expect(opened).toEqual([]);
  });
});
