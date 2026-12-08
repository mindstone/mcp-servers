/**
 * Rate limits are waited out once, as Slack asks; transient failures end
 * quickly and say why.
 *
 * After an HTTP 429 the connector holds that method for Slack's Retry-After;
 * for a read it waits that out and tries once more, and a refused write is
 * never sent again. A second refusal comes back as a structured
 * `rate_limited` answer carrying the retry-after seconds. Other calls to a
 * held method wait for the hold rather than reach Slack early.
 * Repeated server errors give up after the capped retry policy.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

describe('Slack calls wait out a rate limit once and end quickly on repeated failures', () => {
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

  it('waits out Slack\'s Retry-After once and returns the result', async () => {
    const hitAt: number[] = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hitAt.push(Date.now());
        return hitAt.length === 1 ? rateLimitedResponse(1) : historyOk();
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });

    expect(hitAt).toHaveLength(2);
    expect(hitAt[1] - hitAt[0]).toBeGreaterThanOrEqual(990);
    expect(result.isError).not.toBe(true);
    expect((result.json as Record<string, unknown>).ok).toBe(true);
  }, 10_000);

  it('answers rate_limited with the retry-after seconds when Slack refuses again', async () => {
    let hits = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hits++;
        return rateLimitedResponse(1);
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const startedAt = Date.now();
    const result = await c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    const elapsed = Date.now() - startedAt;

    expect(hits).toBe(2);
    expect(elapsed).toBeLessThan(4_000);
    expect(result.isError).toBe(true);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('retry_after_delay');
    expect(j.retry_after_seconds).toBe(1);
    expect(String(j.resolution)).toContain('do not pause or sleep');
  }, 10_000);

  it('holds other calls to a rate-limited method until Slack\'s Retry-After has passed', async () => {
    const hitAt: number[] = [];
    mswServer.use(
      http.post(`${SLACK_API_BASE}/conversations.history`, () => {
        hitAt.push(Date.now());
        return hitAt.length === 1 ? rateLimitedResponse(1) : historyOk();
      }),
      ...createSlackHandlers(),
    );
    const c = await start();

    const first = c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    await vi.waitFor(() => expect(hitAt).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = c.callTool('get_slack_channel_history', { channel: 'C123TEST' });
    const results = await Promise.all([first, second]);

    expect(hitAt).toHaveLength(3);
    for (const later of hitAt.slice(1)) expect(later - hitAt[0]).toBeGreaterThanOrEqual(990);
    for (const r of results) expect((r.json as Record<string, unknown>).ok).toBe(true);
  }, 10_000);

  it('never sends a refused write again, but holds the method for the next call', async () => {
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

    const again = await c.callTool('add_slack_reaction', react);

    expect(hitAt).toHaveLength(2);
    expect(hitAt[1] - hitAt[0]).toBeGreaterThanOrEqual(990);
    expect((again.json as Record<string, unknown>).ok).toBe(true);
  }, 10_000);

  it('a cancelled draft stops waiting on a held look-up and goes no further', async () => {
    let lookups = 0;
    let opened = 0;
    mswServer.use(
      http.post(`${SLACK_API_BASE}/users.info`, () => {
        lookups++;
        return rateLimitedResponse(1);
      }),
      http.post(`${SLACK_API_BASE}/conversations.open`, () => {
        opened++;
        return HttpResponse.json({ ok: true, channel: { id: 'D123TEST' } });
      }),
      ...createSlackHandlers(),
    );
    const c = await start();
    const controller = new AbortController();

    const draft = c.client.callTool(
      { name: 'compose_slack_message', arguments: { target: 'U777', text: 'Draft' } },
      undefined,
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(lookups).toBe(1));
    controller.abort();
    await expect(draft).rejects.toThrow();

    // Past the 1 s hold: an uncancelled wait would have looked the person up again by now.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(lookups).toBe(1);
    expect(opened).toBe(0);
  }, 10_000);

  it('says rate_limited when looking up a #channel name is rate-limited twice', async () => {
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

    expect(hits).toBe(2);
    const j = result.json as Record<string, unknown>;
    expect(j.ok).toBe(false);
    expect(j.code).toBe('rate_limited');
    expect(j.next_step).toBe('retry_after_delay');
    expect(j.retry_after_seconds).toBe(1);
    expect(String(j.resolution)).toContain('do not pause or sleep');
    expect(String(j.resolution)).toContain('channel ID');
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
    expect(j.next_step).toBe('retry_after_delay');
    expect(j.retry_after_seconds).toBe(45);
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
    expect(j.next_step).toBe('retry_after_delay');
    expect(j.retry_after_seconds).toBeUndefined();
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
    expect(j.next_step).toBe('retry_after_delay');
    expect(j.retry_after_seconds).toBe(30);
    expect(String(j.resolution)).toContain('30 seconds');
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
    expect(String(j.resolution)).not.toContain('holds the call');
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

  it('stops waiting when the tool call is cancelled', async () => {
    const { holdMethod, runWithToolCallSignal, waitForMethod } = await import('../src/rateLimitHold.js');
    holdMethod('search.messages', 30);
    const controller = new AbortController();
    const waiting = runWithToolCallSignal(controller.signal, () => waitForMethod('search.messages'));
    setTimeout(() => controller.abort(), 50);

    const startedAt = Date.now();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('refuses a held method at once for best-effort calls, with the seconds left', async () => {
    const { holdMethod, waitForMethod, withoutRateLimitWait } = await import('../src/rateLimitHold.js');
    const { isRateLimitError, rateLimitRetryAfterSeconds } = await import('../src/utils.js');
    holdMethod('users.info', 30);

    const error = await withoutRateLimitWait(() => waitForMethod('users.info')).catch((e: unknown) => e);

    expect(isRateLimitError(error)).toBe(true);
    expect(rateLimitRetryAfterSeconds(error)).toBe(30);
  });

  it('keeps the longer of two holds', async () => {
    const { holdMethod, waitForMethod, withoutRateLimitWait } = await import('../src/rateLimitHold.js');
    const { rateLimitRetryAfterSeconds } = await import('../src/utils.js');
    holdMethod('conversations.history', 30);
    holdMethod('conversations.history', 5);

    const error = await withoutRateLimitWait(() => waitForMethod('conversations.history')).catch((e: unknown) => e);

    expect(rateLimitRetryAfterSeconds(error)).toBe(30);
  });
});
