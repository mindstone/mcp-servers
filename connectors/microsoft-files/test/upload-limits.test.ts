import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { MCP_MESSAGE_MAX_BYTES, UPLOAD_BINARY_MAX_BYTES, UPLOAD_TEXT_MAX_BYTES } from '../src/files.js';
import {
  createMicrosoftConfigDir,
  createTestClient,
  type McpTestClient,
  type MicrosoftTestConfig,
} from './fixtures/mcp-test-client.js';

// The whole upload_file request, content included, travels as one MCP message.
// The MCP SDK's stdio transport refuses a message over 10 MiB (and closes the
// connection), so that, not OneDrive, sets the largest file this tool can send.
function uploadRequestBytes(content: string, encoding: 'utf8' | 'base64'): number {
  const message = {
    jsonrpc: '2.0',
    id: 123456,
    method: 'tools/call',
    params: {
      name: 'upload_file',
      arguments: { path: `/Documents/${'a long folder name/'.repeat(20)}report.bin`, content, encoding },
      _meta: { progressToken: 'p'.repeat(64) },
    },
  } as JSONRPCMessage;
  return Buffer.byteLength(serializeMessage(message));
}

describe('upload_file size ceiling', () => {
  it('uses the MCP SDK stdio message limit', () => {
    expect(MCP_MESSAGE_MAX_BYTES).toBe(STDIO_DEFAULT_MAX_BUFFER_SIZE);
  });

  it('a binary file of the stated maximum fits in one message as base64', () => {
    const content = Buffer.alloc(UPLOAD_BINARY_MAX_BYTES, 0xff).toString('base64');
    expect(uploadRequestBytes(content, 'base64')).toBeLessThanOrEqual(STDIO_DEFAULT_MAX_BUFFER_SIZE);
  });

  it('a plain text file of the stated maximum fits in one message', () => {
    const content = 'a'.repeat(UPLOAD_TEXT_MAX_BYTES);
    expect(uploadRequestBytes(content, 'utf8')).toBeLessThanOrEqual(STDIO_DEFAULT_MAX_BUFFER_SIZE);
  });

  it('text full of characters JSON escapes can pass the limit at that size, as the description warns', () => {
    const content = 'a,"b"\n'.repeat(Math.floor(UPLOAD_TEXT_MAX_BYTES / 7));
    expect(uploadRequestBytes(content, 'utf8')).toBeGreaterThan(STDIO_DEFAULT_MAX_BUFFER_SIZE);
  });

  describe('tool description', () => {
    let client: McpTestClient;
    let cfg: MicrosoftTestConfig;

    beforeAll(async () => {
      cfg = createMicrosoftConfigDir();
      client = await createTestClient({ env: { MS_CLIENT_ID: 'mock-client-id', MS_CONFIG_DIR: cfg.configPath } });
    });

    afterAll(async () => {
      if (client) await client.close();
      if (cfg) cfg.cleanup();
    });

    it('states the real ceiling rather than OneDrive’s file size limit', async () => {
      const { tools } = await client.client.listTools();
      const description = tools.find((t) => t.name === 'upload_file')?.description ?? '';
      expect(description).not.toMatch(/only size limit is the one OneDrive sets/);
      expect(description).toContain('9.9 MB of plain text');
      expect(description).toMatch(/less when it has many line breaks, quotes or backslashes/);
      expect(description).toContain('7.4 MB of binary');
    });
  });
});
