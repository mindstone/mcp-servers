/**
 * Rate limits are answered at once; transient failures end quickly and say why.
 *
 * After an HTTP 429 the connector holds that method for Slack's Retry-After
 * and answers straight away with a structured `rate_limited` result carrying
 * the seconds left. Nothing waits inside the connector and no refused call,
 * read or write, is sent again. A call to a held method is refused without a
 * Slack request. A page walk refused part way returns what it already found,
 * marked incomplete. The words tell the AI to carry on, not to pause or sleep.
 * Repeated server errors give up after the capped retry policy.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { createSlackHandlers, SLACK_API_BASE } from './fixtures/slack-mock-api.js';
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

function rateLimitedResponse(retryAfterSeconds = 1) {
  return HttpResponse.json(
    { ok: false, error: 'ratelimited' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
  );
}

const historyOk = () =>
  HttpResponse.json({ ok: true, messages: [{ type: 'message', user: 'U123', text: 'hi', ts: '1704067200.000100' }], has_more: false });

/**
 * The words every rate-limit answer gives the AI: answer now, never wait. No
 * countdown sentence ("can be tried again after N seconds"), which invited
 * polling and shell sleeps; the person is told when to ask again instead.
 * `held`: the call was refused by the connector's hold, so the words say it
 * was already refused and not sent to Slack.
 */
function expectCarryOnWords(resolution: unknown, seconds?: number, held?: boolean) {
  const text = String(resolution);
  expect(text).toContain('do not call this kind of request again, retry, poll or sleep in this request');
  expect(text).toContain('Carry on');
  expect(text).toContain('answer now with what you have');
  expect(text).toMatch(/it can be asked again (in about a minute|in about \d+ minutes|later; Slack gave no time)\./);
  expect(text).not.toContain('a few minutes');
  if (seconds !== undefined) expect(text).toContain(`about ${seconds} more seconds`);
  if (held === true) {
    expect(text).toContain('already refused');
    expect(text).toContain('not sent to Slack');
  }
  if (held === false) expect(text).not.toContain('already refused');
  expect(text).not.toContain('tried again after');
  expect(text).not.toContain('straight away');
  expect(text).not.toContain('holds the call');
}

function rtsMessage(ts: string, content: string) {
  return {
    author_user_id: 'U123',
    channel_id: 'C123TEST',
    channel_name: 'general',
    message_ts: ts,
    content,
    permalink: `https://test.slack.com/archives/C123TEST/p${ts.replace('.', '')}`,
  };
}

describe('Slack calls refused for rate limit are answered at once', () => {
  let client: McpTestClient | undefined;
  let cfg: SlackTestConfig | undefined;

  async function start(env: Record<string, string> = {}) {
    cfg = createSlackConfigDir({
      tokens: { botToken: 'xoxb-mock', userToken: 'xoxp-mock', botUserId: 'U999BOT' },
    });
    client = await createTestClient({
      env: { ...CLIENT_ENV, SLACK_CONFIG_PATH: cfg.configPath, ...env },
    });
    return client;
  }

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
    client = undefined;
    cfg = undefined;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('answers a refused read at once and never sends it again', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hits++;
        return hits === 1 ? rateLimitedResponse(3) : historyOk();
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    const elapsed = Date.now() - startedAt;

    expect(hits).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(3);
    expectCarryOnWords(j.resolution, 3, false);
  }, 10_000);

  it('refuses a held method at once without asking Slack', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hits++;
        return historyOk();
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    // The hold is set on its own, so nothing about the first refusal can mask this.
    const { holdMethod } = await import('../src/rateLimitHold.js');
    holdMethod('conversations.history', 3);

    const startedAt = Date.now();
    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    const elapsed = Date.now() - startedAt;

    expect(hits).toBe(0);
    expect(elapsed).toBeLessThan(1_000);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBeGreaterThanOrEqual(2);
    expect(j.retry_after_seconds).toBeLessThanOrEqual(3);
    expectCarryOnWords(j.resolution, undefined, true);
  }, 10_000);

  it('never sends a refused write again; the next call is refused while held and goes through after', async () => {
    const hitAt: number[] = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/reactions.add`, () => {
        hitAt.push(Date.now());
        return hitAt.length === 1 ? rateLimitedResponse(1) : HttpResponse.json({ ok: true });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    const react = { channel: 'C123TEST', timestamp: '1704067200.000100', name: 'eyes' };

    const startedAt = Date.now();
    const refused = await c.callTool('add_slack_reaction', react);

    expect(hitAt).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(900);
    const j = refused.json as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.retry_after_seconds).toBe(1);
    expectCarryOnWords(j.resolution, 1, false);

    const held = await c.callTool('add_slack_reaction', react);
    expect(hitAt).toHaveLength(1);
    expect((held.json as Record<string, unknown>).code).toBe('rate_limited');
    expectCarryOnWords((held.json as Record<string, unknown>).resolution, undefined, true);

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const again = await c.callTool('add_slack_reaction', react);

    expect(hitAt).toHaveLength(2);
    expect((again.json as Record<string, unknown>).ok).toBe(true);
  }, 10_000);

  it('a draft whose person look-up is refused answers at once and opens nothing', async () => {
    let lookups = 0;
    let opened = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        lookups++;
        return rateLimitedResponse(2);
      }),
      http.post(`${SLACK_API_BASE}/conversations.open`, () => {
        opened++;
        return HttpResponse.json({ ok: true, channel: { id: 'D123TEST' } });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('compose_slack_message', { target: 'U777', text: 'Draft' });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(lookups).toBe(1);
    expect(opened).toBe(0);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(2);
    expectCarryOnWords(j.resolution, 2, false);
  }, 10_000);

  it('a draft tried while the person look-up is held says it was already refused and not sent', async () => {
    let lookups = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        lookups++;
        return HttpResponse.json({ ok: true, user: { id: 'U777', name: 'jane' } });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    const { holdMethod } = await import('../src/rateLimitHold.js');
    holdMethod('users.info', 3);

    const result = await c.callTool('compose_slack_message', { target: 'U777', text: 'Draft' });

    expect(lookups).toBe(0);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expectCarryOnWords(j.resolution, undefined, true);
    expect(String(j.resolution)).toContain('This call was not sent to Slack');
  }, 10_000);

  it('says rate_limited at once when looking up a #channel name is refused', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.list`, () => {
        hits++;
        return rateLimitedResponse(1);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_channel_history', { channel: '#general' });

    expect(hits).toBe(1);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(1);
    expectCarryOnWords(j.resolution, 1);
    expect(String(j.resolution)).toContain('channel ID');
  }, 10_000);

  it('a search page walk refused part way returns the pages it has', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/assistant.search.context`, async ({ request }) => {
        hits++;
        const cursor = new URLSearchParams(await request.text()).get('cursor');
        if (!cursor) {
          return HttpResponse.json({
            ok: true,
            results: { messages: [rtsMessage('1704067200.000001', 'Acme Widget kickoff')] },
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        if (cursor === 'page-2') {
          return HttpResponse.json({
            ok: true,
            results: { messages: [rtsMessage('1704067200.000002', 'Acme Widget launch date')] },
            response_metadata: { next_cursor: 'page-3' },
          });
        }
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('search_slack_messages', { query: 'launch', page: 3 });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(hits).toBe(3);
    const j = result.json as Record<string, unknown> & { messages?: Array<Record<string, unknown>> };
    expect(j.ok).toBe(true);
    expect(j.messages?.map((m) => m.ts_slack)).toEqual(['1704067200.000001', '1704067200.000002']);
    expect(j.page_walk_truncated).toBe(true);
    expect(j.incomplete).toBe(true);
    expect(j.incomplete_reason).toBe('rate_limited');
    expect(j.retry_after_seconds).toBe(2);
    expectCarryOnWords(j.incomplete_note, 2, false);
    expect(j.hint).toBeUndefined();
    expect(j.pageCount).toBe(2);
    expect(j.hasMore).toBe(true);
  }, 10_000);

  it('a search page walk stopped by a hold says only the next page was not sent', async () => {
    let hits = 0;
    let holdMethod: ((method: string, seconds: number) => void) | undefined;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/assistant.search.context`, async ({ request }) => {
        hits++;
        const cursor = new URLSearchParams(await request.text()).get('cursor');
        if (!cursor) {
          return HttpResponse.json({
            ok: true,
            results: { messages: [rtsMessage('1704067200.000001', 'Acme Widget kickoff')] },
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        // Another call is refused meanwhile, so the method is held before page 3.
        holdMethod?.('assistant.search.context', 3);
        return HttpResponse.json({
          ok: true,
          results: { messages: [rtsMessage('1704067200.000002', 'Acme Widget launch date')] },
          response_metadata: { next_cursor: 'page-3' },
        });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    ({ holdMethod } = await import('../src/rateLimitHold.js'));

    const result = await c.callTool('search_slack_messages', { query: 'launch', page: 3 });

    expect(hits).toBe(2);
    const j = result.json as Record<string, unknown> & { messages?: Array<Record<string, unknown>> };
    expect(j.ok).toBe(true);
    expect(j.messages?.map((m) => m.ts_slack)).toEqual(['1704067200.000001', '1704067200.000002']);
    expect(j.incomplete_reason).toBe('rate_limited');
    expectCarryOnWords(j.incomplete_note, undefined, true);
    expect(String(j.incomplete_note)).toContain('The next page was not sent to Slack');
    expect(String(j.incomplete_note)).not.toContain('This call was not sent');
  }, 10_000);

  it('a name-filtered user list refused part way returns the users it has', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/users.list`, () => {
        hits++;
        if (hits === 1) {
          return HttpResponse.json({
            ok: true,
            members: [
              { id: 'U100', name: 'jane', real_name: 'Jane Example', is_bot: false, deleted: false, profile: { display_name: 'Jane' } },
              { id: 'U101', name: 'sam', real_name: 'Sam Sample', is_bot: false, deleted: false, profile: { display_name: 'Sam' } },
            ],
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('list_slack_users', { name: 'jane' });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(hits).toBe(2);
    const j = result.json as Record<string, unknown> & { users?: Array<Record<string, unknown>> };
    expect(j.ok).toBe(true);
    expect(j.users?.map((u) => u.id)).toEqual(['U100']);
    expect(j.incomplete).toBe(true);
    expect(j.incomplete_reason).toBe('rate_limited');
    expect(j.retry_after_seconds).toBe(2);
    expectCarryOnWords(j.incomplete_note, 2);
  }, 10_000);

  it('a thread permalink refused part way returns the replies it has, saying the link was not reached', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.replies`, () => {
        hits++;
        if (hits === 1) {
          return HttpResponse.json({
            ok: true,
            messages: [
              { type: 'message', user: 'U123', text: 'thread start', ts: '1704067200.123456' },
              { type: 'message', user: 'U123', text: 'first reply', ts: '1704067201.000001' },
            ],
            has_more: true,
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('get_slack_message_by_link', {
      url: 'https://test.slack.com/archives/C123TEST/p1704067299000001?thread_ts=1704067200.123456',
    });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(hits).toBe(2);
    expect(result.isError).toBeFalsy();
    const j = result.json as Record<string, unknown> & { thread_context?: Array<Record<string, unknown>> };
    expect(j.ok).toBe(true);
    expect(j.message).toBeNull();
    expect(j.linked_message_found).toBe(false);
    expect(j.thread_context?.map((m) => m.ts_slack)).toEqual(['1704067200.123456', '1704067201.000001']);
    expect(j.incomplete).toBe(true);
    expect(j.incomplete_reason).toBe('rate_limited');
    expect(j.retry_after_seconds).toBe(2);
    expect(String(j.incomplete_note)).toContain('linked reply was not reached');
    expectCarryOnWords(j.incomplete_note, 2);
  }, 10_000);

  it('a thread permalink refused on its first page is an error', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.replies`, () => {
        hits++;
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_message_by_link', {
      url: 'https://test.slack.com/archives/C123TEST/p1704067299000001?thread_ts=1704067200.123456',
    });

    expect(hits).toBe(1);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.retry_after_seconds).toBe(2);
  }, 10_000);

  it('a saved-messages walk refused part way does not say there are no saved messages', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/assistant.search.context`, () => {
        hits++;
        if (hits === 1) {
          return HttpResponse.json({
            ok: true,
            results: { messages: [] },
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_saved_messages', { page: 2 });

    expect(hits).toBe(2);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(true);
    expect(j.total).toBe(0);
    expect(j.incomplete).toBe(true);
    expect(j.note).toBeUndefined();
    expect(j.hint).toBeUndefined();
    expect(j.pageCount).toBe(1);
    expect(j.hasMore).toBe(true);
  }, 10_000);

  it('a read refused on its first page is an error, not an empty result', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/assistant.search.context`, () => {
        hits++;
        return rateLimitedResponse(2);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('search_slack_messages', { query: 'launch', page: 3 });

    expect(hits).toBe(1);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(2);
  }, 10_000);

  it('answers a rate-limited file upload without sending it again', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-rl-upload-'));
    const workspaceFile = path.join(workspaceDir, 'report.txt');
    fs.writeFileSync(workspaceFile, 'quarterly report contents');
    vi.stubEnv('MCP_WORKSPACE_PATH', workspaceDir);
    let posts = 0;
    let completed = 0;
    mswServer.use(
      http.post('https://files.slack.com/upload/v1/:uploadId', () => {
        posts++;
        return HttpResponse.text('slow down', { status: 429, headers: { 'Retry-After': '20' } });
      }),
      http.post(`${SLACK_API_BASE}/files.completeUploadExternal`, () => {
        completed++;
        return HttpResponse.json({ ok: true, files: [] });
      }),
      ...createSlackHandlers(),
    );
    try {
      const c = await start();
      const result = await c.callTool('upload_slack_file', { file_path: workspaceFile });

      expect(posts).toBe(1);
      expect(completed).toBe(0);
      const j = result.json as Record<string, unknown>;
      expect(j.ok).toBe(false);
      expect(j.code).toBe('rate_limited');
      expect(j.next_step).toBe('continue_without_waiting');
      expect(j.retry_after_seconds).toBe(20);
      expectCarryOnWords(j.resolution, 20);
      expect(String(j.action_required)).not.toMatch(/retry the upload/i);
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  }, 10_000);

  it('gives up on repeated server errors after the default capped retries', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hits++;
        return HttpResponse.json({ ok: false }, { status: 500 });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });

    // Default policy: 2 retries (3 attempts). The backoff ceiling is checked
    // deterministically in 'retry policy' below, not by wall clock.
    expect(hits).toBe(3);
    const j = result.json as { ok?: boolean } | null;
    expect((j && j.ok === false) || result.isError === true).toBe(true);
  }, 12_000);

  // Twelve uncached authors: three batches of name look-ups.
  function historyWithManyAuthors() {
    const messages = Array.from({ length: 12 }, (_, i) => ({
      type: 'message',
      user: `U${String(i).padStart(3, '0')}AUTHOR`,
      text: `message ${i}`,
      ts: `17040672${String(i).padStart(2, '0')}.000100`,
    }));
    return http.post(`${SLACK_API_BASE}/conversations.history`, () =>
      HttpResponse.json({ ok: true, messages, has_more: false }),
    );
  }

  it('stops name look-ups after a rate limit and still returns the messages', async () => {
    let userInfoHits = 0;
    mswServer.use(
      historyWithManyAuthors(),
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        userInfoHits++;
        return HttpResponse.json(
          { ok: false, error: 'ratelimited' },
          { status: 429, headers: { 'Retry-After': '30' } },
        );
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });

    const j = result.json as Record<string, unknown> & { messages?: Array<Record<string, unknown>> };
    expect(j.ok).toBe(true);
    expect(j.messages).toHaveLength(12);
    expect(j.messages?.[0].user).toBe('U000AUTHOR');
    expect(j.messages?.[0].user_name).toBeUndefined();
    // Only the first batch of five is tried; later batches are not started.
    expect(userInfoHits).toBeLessThanOrEqual(5);
    expect(String(j.user_names_note)).toContain('rate-limit');
    expect(String(j.user_names_note)).toContain('retry, poll or sleep');
    expect(j.user_names_retry_after_seconds).toBe(30);
  }, 10_000);

  it('does not hold up the messages for names while users.info is held', async () => {
    let userInfoHits = 0;
    mswServer.use(
      historyWithManyAuthors(),
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        userInfoHits++;
        return rateLimitedResponse(30);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    const hitsAfterFirst = userInfoHits;

    const startedAt = Date.now();
    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(userInfoHits).toBe(hitsAfterFirst);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(true);
    expect(j.user_names_retry_after_seconds).toBeGreaterThanOrEqual(28);
  }, 10_000);

  it('stops name look-ups after a server failure and still returns the messages', async () => {
    let userInfoHits = 0;
    mswServer.use(
      historyWithManyAuthors(),
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        userInfoHits++;
        return HttpResponse.json({ ok: false }, { status: 503 });
      }),
      ...createSlackHandlers(),
    );
    const c = await start({ SLACK_MAX_RETRIES: '0' });

    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });

    const j = result.json as Record<string, unknown> & { messages?: unknown[] };
    expect(j.ok).toBe(true);
    expect(j.messages).toHaveLength(12);
    expect(userInfoHits).toBeLessThanOrEqual(5);
    expect(String(j.user_names_note)).toContain('could not be looked up');
    expect(j.user_names_retry_after_seconds).toBeUndefined();
  }, 10_000);

  it('answers a rate-limited file download with rate_limited and the retry-after seconds', async () => {
    mswServer.use(
      http.get('https://files.slack.com/files-pri/:teamFile/download/:filename', () =>
        HttpResponse.text('slow down', { status: 429, headers: { 'Retry-After': '45' } }),
      ),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('download_slack_file', { file_id: 'F0123456789' });
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(45);
    expectCarryOnWords(j.resolution, 45);
  }, 10_000);

  it('reads a Retry-After HTTP date on a rate-limited file download', async () => {
    const at = new Date(Date.now() + 120_000).toUTCString();
    mswServer.use(
      http.get('https://files.slack.com/files-pri/:teamFile/download/:filename', () =>
        HttpResponse.text('slow down', { status: 429, headers: { 'Retry-After': at } }),
      ),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('download_slack_file', { file_id: 'F0123456789' });
    const j = result.json as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.retry_after_seconds).toBeGreaterThanOrEqual(115);
    expect(j.retry_after_seconds).toBeLessThanOrEqual(120);
    expectCarryOnWords(j.resolution);
  }, 10_000);

  it('a rate-limited file download without Retry-After gives no seconds', async () => {
    mswServer.use(
      http.get('https://files.slack.com/files-pri/:teamFile/download/:filename', () =>
        HttpResponse.text('slow down', { status: 429 }),
      ),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('download_slack_file', { file_id: 'F0123456789' });
    const j = result.json as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBeUndefined();
    expectCarryOnWords(j.resolution);
    expect(String(j.resolution)).toContain('Slack did not say for how long, so do not call this kind of request again');
    expect(String(j.resolution)).toContain('it can be asked again later; Slack gave no time.');
    expect(String(j.resolution)).not.toContain('longer than the person should wait');
  }, 10_000);

  it('honours SLACK_MAX_RETRIES for the attempt count', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hits++;
        return HttpResponse.json({ ok: false }, { status: 500 });
      }),
      ...createSlackHandlers(),
    );
    const c = await start({ SLACK_MAX_RETRIES: '0' });

    await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    expect(hits).toBe(1);
  }, 10_000);
});

describe('retry policy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('defaults to 2 retries with a capped backoff', async () => {
    vi.stubEnv('SLACK_MAX_RETRIES', '');
    vi.resetModules();
    const { SLACK_RETRY_CONFIG } = await import('../src/types.js');
    expect(SLACK_RETRY_CONFIG).toMatchObject({
      retries: 2,
      factor: 2,
      minTimeout: 1_000,
      maxTimeout: 5_000,
    });
  });
});

describe('library rate-limit errors map to the rate_limited answer', () => {
  // Shaped like @slack/web-api's WebAPIRateLimitedError.
  function libraryRateLimitError(retryAfter: number) {
    const err = new Error(
      `A rate-limit has been reached, you may retry this request in ${retryAfter} seconds`,
    ) as Error & { code: string; retryAfter: number };
    err.code = 'slack_webapi_rate_limited_error';
    err.retryAfter = retryAfter;
    return err;
  }

  it('isRateLimitError recognises the library error and the body form', async () => {
    const { isRateLimitError } = await import('../src/utils.js');
    expect(isRateLimitError(libraryRateLimitError(30))).toBe(true);
    expect(isRateLimitError({ data: { error: 'ratelimited' } })).toBe(true);
    expect(isRateLimitError(new Error('boom'))).toBe(false);
  });

  it('withErrorHandling turns the library error into rate_limited with retry_after_seconds', async () => {
    const { withErrorHandling } = await import('../src/utils.js');
    const handler = withErrorHandling(async () => {
      throw libraryRateLimitError(30);
    });
    const result = (await handler({} as never, {} as never)) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    const j = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('continue_without_waiting');
    expect(j.retry_after_seconds).toBe(30);
    expectCarryOnWords(j.resolution, 30);
  });

  it('does not promise a hold when Slack gave no Retry-After', async () => {
    const { withErrorHandling } = await import('../src/utils.js');
    const handler = withErrorHandling(async () => {
      throw Object.assign(new Error('ratelimited'), { data: { ok: false, error: 'ratelimited' } });
    });
    const result = (await handler({} as never, {} as never)) as { content: Array<{ text: string }> };
    const j = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(j.code).toBe('rate_limited');
    expect(j.retry_after_seconds).toBeUndefined();
    expectCarryOnWords(j.resolution);
  });

  it('tells the person when to ask again in whole minutes, so the words do not count down', async () => {
    const { rateLimitResolution } = await import('../src/utils.js');
    expect(rateLimitResolution(45)).toContain('it can be asked again in about a minute.');
    expect(rateLimitResolution(12)).toContain('it can be asked again in about a minute.');
    expect(rateLimitResolution(60)).toContain('it can be asked again in about a minute.');
    expect(rateLimitResolution(90)).toContain('it can be asked again in about 2 minutes.');
    expect(rateLimitResolution(undefined)).toContain('it can be asked again later; Slack gave no time.');
    // Only the seconds differ between two refusals of the same kind a moment apart.
    expect(rateLimitResolution(45, true).replace('45', 'N')).toBe(rateLimitResolution(32, true).replace('32', 'N'));
  });

  it('ignores a Retry-After too large to hold for in milliseconds', async () => {
    const { rateLimitRetryAfterSeconds } = await import('../src/utils.js');
    const error = { code: 'slack_webapi_rate_limited_error', retryAfter: Number.MAX_VALUE };
    expect(rateLimitRetryAfterSeconds(error)).toBeUndefined();
    expect(rateLimitRetryAfterSeconds({ ...error, retryAfter: 30 })).toBe(30);
  });
});

describe('rate-limit holds', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('refuses a held method at once, with the seconds left', async () => {
    const { holdMethod, refuseIfHeld } = await import('../src/rateLimitHold.js');
    const { isHeldRefusal, isRateLimitError, rateLimitRetryAfterSeconds } = await import('../src/utils.js');
    holdMethod('users.info', 30);

    let error: unknown;
    try {
      refuseIfHeld('users.info');
    } catch (e) {
      error = e;
    }

    expect(isRateLimitError(error)).toBe(true);
    expect(isHeldRefusal(error)).toBe(true);
    expect(rateLimitRetryAfterSeconds(error)).toBe(30);
    expect(() => refuseIfHeld('conversations.history')).not.toThrow();
  });

  it('keeps the longer of two holds', async () => {
    const { holdMethod, refuseIfHeld } = await import('../src/rateLimitHold.js');
    const { rateLimitRetryAfterSeconds } = await import('../src/utils.js');
    holdMethod('conversations.history', 30);
    holdMethod('conversations.history', 5);

    let error: unknown;
    try {
      refuseIfHeld('conversations.history');
    } catch (e) {
      error = e;
    }

    expect(rateLimitRetryAfterSeconds(error)).toBe(30);
  });
});
