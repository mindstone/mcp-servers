import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './helpers/setup.js';
import { createWorkdayHandlers } from './helpers/workday-mock-server.js';
import { createTestClient, type McpTestClient } from './helpers/mcp-test-client.js';
import {
  MOCK_HOST,
  MOCK_TENANT,
  MOCK_CLIENT_ID,
  MOCK_CLIENT_SECRET,
  TOKEN_URL,
  API_BASE,
  createTokenResponse,
  createWorker,
} from './fixtures/workday-data.js';

describe('list_workday_workers', () => {
  let testClient: McpTestClient;

  afterEach(async () => {
    if (testClient) await testClient.close();
    vi.unstubAllEnvs();
  });

  it('returns structured worker list with allowed fields', async () => {
    mswServer.use(...createWorkdayHandlers());

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', {});
    const json = result.json as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.workers).toBeDefined();
    expect(Array.isArray(json.workers)).toBe(true);
    expect(json.count).toBeGreaterThan(0);
    expect(json.total).toBeDefined();
    expect(json.pagination).toBeDefined();
  });

  it('filters search results client-side without forwarding a search param', async () => {
    let forwardedSearch: string | null = null;
    const seenOffsets: string[] = [];

    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async ({ request }) => {
        const url = new URL(request.url);
        forwardedSearch = url.searchParams.get('search');
        seenOffsets.push(url.searchParams.get('offset') ?? '');
        return HttpResponse.json({
          data: [
            createWorker({ id: 'w-1', descriptor: 'Jane Smith', primaryWorkEmail: 'jane.smith@acme.com' }),
            createWorker({ id: 'w-2', descriptor: 'John Doe', primaryWorkEmail: 'john.doe@acme.com' }),
            createWorker({ id: 'w-3', descriptor: 'Janet Van Dyne', primaryWorkEmail: 'janet@acme.com' }),
          ],
          total: 3,
        });
      }),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'jane smith' });
    const json = result.json as {
      ok: boolean;
      workers: Array<{ id: string }>;
      total: number;
      search: { mode: string; scannedWorkers: number };
    };
    expect(json.ok).toBe(true);
    expect(json.workers.map((w) => w.id)).toEqual(['w-1']);
    expect(json.total).toBe(1);
    expect(json.search.mode).toBe('client-side');
    expect(json.search.scannedWorkers).toBe(3);
    // The Workday /workers collection documents only limit/offset — the search
    // term must not be forwarded as a (silently ignored) query param.
    expect(forwardedSearch).toBeNull();
    expect(seenOffsets).toEqual(['0']);
  });

  it('matches search case-insensitively across name, email, and title', async () => {
    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async () =>
        HttpResponse.json({
          data: [
            createWorker({ id: 'w-1', descriptor: 'Jane Smith', businessTitle: 'Staff Engineer' }),
            createWorker({ id: 'w-2', descriptor: 'John Doe', primaryWorkEmail: 'engineer.john@acme.com' }),
            createWorker({ id: 'w-3', descriptor: 'Bob Ross', businessTitle: 'Designer' }),
          ],
          total: 3,
        }),
      ),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'ENGINEER' });
    const json = result.json as { ok: boolean; workers: Array<{ id: string }> };
    expect(json.ok).toBe(true);
    expect(json.workers.map((w) => w.id)).toEqual(['w-1', 'w-2']);
  });

  it('scans the whole tenant, past the first 1000 workers, to find a match', async () => {
    const tenantSize = 2500;
    let requests = 0;
    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async ({ request }) => {
        requests++;
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 20);
        const data = Array.from({ length: Math.max(0, Math.min(limit, tenantSize - offset)) }, (_, i) =>
          createWorker({
            id: `w-${offset + i}`,
            descriptor: offset + i === 2345 ? 'Zelda Quartermain' : `Worker ${offset + i}`,
            primaryWorkEmail: `worker${offset + i}@acme.com`,
            businessTitle: 'Analyst',
          }),
        );
        return HttpResponse.json({ data, total: tenantSize });
      }),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'quartermain' });
    const json = result.json as {
      ok: boolean;
      workers: Array<{ id: string }>;
      total: number;
      search: { scannedWorkers: number; scanLimitReached?: boolean; incomplete?: boolean };
    };
    expect(json.ok).toBe(true);
    expect(json.workers.map((w) => w.id)).toEqual(['w-2345']);
    expect(json.total).toBe(1);
    expect(json.search.scannedWorkers).toBe(tenantSize);
    expect(json.search.scanLimitReached).toBeUndefined();
    expect(json.search.incomplete).toBeUndefined();
    expect(requests).toBe(25);
  });

  it('stops and says so when Workday ignores offset and repeats a page', async () => {
    let requests = 0;
    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async () => {
        requests++;
        const data = Array.from({ length: 100 }, (_, i) =>
          createWorker({ id: `w-${i}`, descriptor: `Worker ${i}` }),
        );
        return HttpResponse.json({ data, total: 100000 });
      }),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'no-such-person' });
    const json = result.json as {
      ok: boolean;
      total: number;
      search: { scannedWorkers: number; incomplete?: boolean; note?: string };
    };
    expect(json.ok).toBe(true);
    expect(json.total).toBe(0);
    expect(requests).toBe(2);
    expect(json.search.scannedWorkers).toBe(100);
    expect(json.search.incomplete).toBe(true);
    expect(json.search.note).toContain('same page');
  });

  it('stops when Workday cycles between pages it already sent, even with no total', async () => {
    let requests = 0;
    const pageOf = (prefix: string) =>
      Array.from({ length: 100 }, (_, i) => createWorker({ id: `${prefix}-${i}`, descriptor: `Worker ${prefix} ${i}` }));
    mswServer.use(
      http.post(TOKEN_URL, async () => HttpResponse.json(createTokenResponse())),
      http.get(`${API_BASE}/workers`, async () => {
        requests++;
        // A, B, A, B ...: no two pages in a row are the same, and no total is sent.
        return HttpResponse.json({ data: pageOf(requests % 2 === 1 ? 'a' : 'b') });
      }),
    );
    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'no-such-person' });
    const json = result.json as { ok: boolean; search: { scannedWorkers: number; incomplete?: boolean; note?: string } };
    expect(json.ok).toBe(true);
    expect(requests).toBe(3);
    expect(json.search.scannedWorkers).toBe(200);
    expect(json.search.incomplete).toBe(true);
    expect(json.search.note).toContain('same page');
  });

  it('stops on a repeated page whose workers carry no id', async () => {
    let requests = 0;
    mswServer.use(
      http.post(TOKEN_URL, async () => HttpResponse.json(createTokenResponse())),
      http.get(`${API_BASE}/workers`, async () => {
        requests++;
        const data = Array.from({ length: 100 }, (_, i) => {
          const { id: _id, ...worker } = createWorker({ descriptor: `Worker ${i}` });
          return worker;
        });
        return HttpResponse.json({ data });
      }),
    );
    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'no-such-person' });
    const json = result.json as { ok: boolean; search: { incomplete?: boolean } };
    expect(json.ok).toBe(true);
    expect(requests).toBe(2);
    expect(json.search.incomplete).toBe(true);
  });

  it('stops scanning when the caller cancels the search', async () => {
    let requests = 0;
    const controller = new AbortController();
    mswServer.use(
      http.post(TOKEN_URL, async () => HttpResponse.json(createTokenResponse())),
      http.get(`${API_BASE}/workers`, async ({ request }) => {
        requests++;
        if (requests === 3) controller.abort();
        const offset = Number(new URL(request.url).searchParams.get('offset') ?? 0);
        const data = Array.from({ length: 100 }, (_, i) =>
          createWorker({ id: `w-${offset + i}`, descriptor: `Worker ${offset + i}` }),
        );
        return HttpResponse.json({ data, total: 100000 });
      }),
    );
    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    await expect(
      testClient.client.callTool(
        { name: 'list_workday_workers', arguments: { search: 'no-such-person' } },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    // Give an uncancelled scan time to keep going, then check it did not.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests).toBeLessThan(6);
  });

  it('keeps only the requested window of matches, with the full match count', async () => {
    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const data = Array.from({ length: Math.max(0, Math.min(100, 300 - offset)) }, (_, i) =>
          createWorker({ id: `w-${offset + i}`, descriptor: `Analyst ${offset + i}` }),
        );
        return HttpResponse.json({ data, total: 300 });
      }),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { search: 'analyst', limit: 10, offset: 150 });
    const json = result.json as { ok: boolean; workers: Array<{ id: string }>; total: number; pagination: string };
    expect(json.ok).toBe(true);
    expect(json.total).toBe(300);
    expect(json.workers.map((w) => w.id)).toEqual(Array.from({ length: 10 }, (_, i) => `w-${150 + i}`));
    expect(json.pagination).toContain('offset=160');
  });

  it('returns not-configured error when credentials missing', async () => {
    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: '',
        WORKDAY_TENANT: '',
        WORKDAY_CLIENT_ID: '',
        WORKDAY_CLIENT_SECRET: '',
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', {});
    const json = result.json as Record<string, unknown>;
    expect(json.ok).toBe(false);
    expect(json.error).toContain('not configured');
  });

  it('rejects an over-max limit rather than silently clamping it', async () => {
    let capturedLimit: string | null = null;

    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers`, async ({ request }) => {
        const url = new URL(request.url);
        capturedLimit = url.searchParams.get('limit');
        return HttpResponse.json({ data: [], total: 0 });
      }),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('list_workday_workers', { limit: 500 });
    // Fail-closed: the schema rejects over-max input before any request.
    expect(result.isError).toBe(true);
    expect(capturedLimit).toBeNull();
  });
});

describe('get_workday_worker', () => {
  let testClient: McpTestClient;

  afterEach(async () => {
    if (testClient) await testClient.close();
    vi.unstubAllEnvs();
  });

  it('returns worker detail with only allowed fields', async () => {
    mswServer.use(...createWorkdayHandlers());

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('get_workday_worker', { worker_id: 'worker-001' });
    const json = result.json as { ok: boolean; worker: Record<string, unknown> };
    expect(json.ok).toBe(true);
    expect(json.worker.id).toBe('worker-001');
    expect(json.worker.descriptor).toBeDefined();
    expect(json.worker.primaryWorkEmail).toBeDefined();
    expect(json.worker.businessTitle).toBeDefined();
  });

  it('handles 404 for non-existent worker', async () => {
    mswServer.use(
      http.post(TOKEN_URL, async () =>
        HttpResponse.json(createTokenResponse()),
      ),
      http.get(`${API_BASE}/workers/:id`, async () =>
        HttpResponse.json({ error: 'Not found' }, { status: 404 }),
      ),
    );

    testClient = await createTestClient({
      env: {
        WORKDAY_HOST: MOCK_HOST,
        WORKDAY_TENANT: MOCK_TENANT,
        WORKDAY_CLIENT_ID: MOCK_CLIENT_ID,
        WORKDAY_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const result = await testClient.callTool('get_workday_worker', { worker_id: 'nonexistent' });
    const json = result.json as Record<string, unknown>;
    expect(json.ok).toBe(false);
    expect(json.code).toBe('NOT_FOUND');
  });
});
