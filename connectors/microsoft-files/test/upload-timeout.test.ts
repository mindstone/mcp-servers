import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { delay, http } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { createMockApi, type MockApiState } from './fixtures/microsoft-mock-api.js';
import {
  createMicrosoftConfigDir,
  createTestClient,
  type McpTestClient,
  type MicrosoftTestConfig,
} from './fixtures/mcp-test-client.js';

// The request timeout bounds one request to Microsoft, not a whole upload: a
// large file goes up in several chunk requests, each with its own timeout, so
// its size is limited only by what OneDrive accepts.
describe('upload_file request timeout', () => {
  let client: McpTestClient;
  let cfg: MicrosoftTestConfig;
  let state: MockApiState;

  beforeAll(async () => {
    cfg = createMicrosoftConfigDir();
    client = await createTestClient({
      env: {
        MS_CLIENT_ID: 'mock-client-id',
        MS_CONFIG_DIR: cfg.configPath,
        MICROSOFT_REQUEST_TIMEOUT_MS: '600',
      },
    });
  });

  beforeEach(() => {
    const mock = createMockApi();
    state = mock.state;
    mswServer.use(...mock.handlers);
    // Each chunk takes 400ms: under the 600ms timeout on its own, over it in total.
    mswServer.use(
      http.put('https://contoso-my.sharepoint.com/*', async () => {
        await delay(400);
      }),
    );
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  it('applies the timeout to each chunk, so an upload can take longer than one request may', async () => {
    const bytes = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    const result = await client.callTool('upload_file', {
      path: '/Documents/huge.bin',
      content: bytes.toString('base64'),
      encoding: 'base64',
    });
    expect(result.isError).not.toBe(true);
    expect((result.json as { success: boolean }).success).toBe(true);
    const chunks = state.requests.filter((r) => r.url.startsWith('https://contoso-my.sharepoint.com/'));
    expect(chunks).toHaveLength(4);
  }, 20_000);
});
