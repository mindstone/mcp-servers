import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { unwrapUntrusted } from '../src/untrusted-content.js';
import { createMicrosoftConfigDir, createTestClient, type McpTestClient } from './fixtures/mcp-test-client.js';
import { mswServer } from './fixtures/setup.js';

it('returns only the received-mail watch fields and preserves the literal subject as untrusted text', async () => {
  const config = createMicrosoftConfigDir();
  const subject = 'Re: Project "launch" update';
  const receivedDateTime = '2026-01-15T10:00:00Z';
  mswServer.use(http.get(/\/v1\.0\/me\/mailFolders\/[^/]+$/, () => HttpResponse.json({ id: 'fixture-folder-id' })));
  mswServer.use(http.get('https://graph.microsoft.com/v1.0/me/messages', () => HttpResponse.json({
    '@odata.nextLink': 'https://example.com/fixture-continuation',
    value: [{
      id: 'fixture-immutable-id',
      subject,
      receivedDateTime,
      isDraft: false,
      bodyPreview: 'Fixture body omitted from the watch',
      singleValueExtendedProperties: [{ id: 'Integer 0x0E07', value: '2' }],
    }],
  })));
  let client: McpTestClient | undefined;
  try {
    client = await createTestClient({
      env: { MS_CLIENT_ID: 'mock-client-id', MS_CONFIG_DIR: config.configPath },
    });
    const result = await client.callTool('search_emails', { subject_contains: 'ject "launch"', immutable_ids: true });
    expect(result.isError).toBeFalsy();
    expect(result.json).toEqual({
      count: 1,
      hasMore: true,
      emails: [{
        id: 'fixture-immutable-id',
        subject: expect.stringMatching(/^<untrusted-content [^>]+>.*<\/untrusted-content>$/),
        receivedAt: receivedDateTime,
      }],
    });
    const page = result.json as { emails: { subject: string }[] };
    expect(unwrapUntrusted(page.emails[0].subject)).toBe(subject);
  } finally {
    await client?.close();
    config.cleanup();
  }
});
