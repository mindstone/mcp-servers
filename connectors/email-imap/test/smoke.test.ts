import { describe, it, expect, afterAll, afterEach, vi, beforeEach } from 'vitest';
import { createImapMock } from './helpers/imap-mock.js';
import { createSmtpMock } from './helpers/smtp-mock.js';

// Create mocks before any module imports
const { MockImapFlow } = createImapMock();
const { createTransport: mockCreateTransport } = createSmtpMock();

// Mock imapflow and nodemailer at module level
vi.mock('imapflow', () => ({
  ImapFlow: MockImapFlow,
}));

vi.mock('nodemailer', () => ({
  default: { createTransport: mockCreateTransport },
  createTransport: mockCreateTransport,
}));

function expectAttachmentReadInputMetadata(
  tools: ReadonlyArray<{ name: string; _meta?: Record<string, unknown> }>,
): void {
  for (const toolName of ['email_send', 'email_save_draft', 'email_update_draft']) {
    const tool = tools.find(({ name }) => name === toolName);
    expect(tool, `${toolName} must be registered`).toBeDefined();
    expect(tool?._meta?.['files/readInputs']).toEqual({
      version: 1,
      inputs: [{ selector: ['attachments', '*', 'path'], base: 'connectorCwd', expandTilde: true }],
    });
  }
}

describe('Smoke test — tool registration', () => {
  let testClient: Awaited<ReturnType<typeof import('./helpers/mcp-test-client.js').createTestClient>>;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (testClient) await testClient.close();
  });

  it('leaves permission decisions to the host and keeps affected tools destructive', async () => {
    const { createTestClient } = await import('./helpers/mcp-test-client.js');
    testClient = await createTestClient({ env: { EMAIL_IMAP_EMAIL: 'test@example.com', EMAIL_IMAP_PASSWORD: 'test-password', EMAIL_IMAP_PROVIDER: 'icloud', MCP_HOST_BRIDGE_STATE: '' } });
    const { tools } = await testClient.client.listTools();
    const askFirst = /confirm (it |this )?with the user|user (explicit )?(confirmation|approval)|explicit user (confirmation|approval)|confirm[^.]{0,40}with user|ask the user (before|first)/i;
    for (const tool of tools) {
      expect.soft(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }), tool.name).not.toMatch(askFirst);
    }
    for (const name of ['email_update_draft', 'email_delete_draft', 'email_create_mailbox', 'email_rename_mailbox', 'email_delete_mailbox', 'email_move_messages', 'email_delete', 'email_set_flags']) {
      const tool = tools.find((tool) => tool.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it('registers exactly 18 tools with correct names', async () => {
    const { createTestClient } = await import('./helpers/mcp-test-client.js');

    testClient = await createTestClient({
      env: {
        EMAIL_IMAP_EMAIL: 'test@icloud.com',
        EMAIL_IMAP_PASSWORD: 'test-app-password',
        EMAIL_IMAP_PROVIDER: 'icloud',
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    const toolsResult = await testClient.client.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name).sort();

    expect(toolsResult.tools).toHaveLength(18);
    expect(toolNames).toEqual([
      'configure_email_imap',
      'email_check_sign_in',
      'email_create_mailbox',
      'email_delete',
      'email_delete_draft',
      'email_delete_mailbox',
      'email_get_attachment',
      'email_get_mailbox_status',
      'email_get_message',
      'email_list_drafts',
      'email_list_mailboxes',
      'email_move_messages',
      'email_rename_mailbox',
      'email_save_draft',
      'email_search_messages',
      'email_send',
      'email_set_flags',
      'email_update_draft',
    ]);
    expectAttachmentReadInputMetadata(toolsResult.tools);
  });
});

describe('Spawned stdio smoke test', () => {
  it('lists 18 tools from built dist/index.js', async () => {
    const { createStdioTestClient } = await import('@mindstone/mcp-test-harness');
    const { join } = await import('path');

    const distPath = join(import.meta.dirname, '..', 'dist', 'index.js');
    const client = await createStdioTestClient({
      command: 'node',
      args: [distPath],
      env: {
        // No credentials — server should still start and list tools
        EMAIL_IMAP_EMAIL: '',
        EMAIL_IMAP_PASSWORD: '',
        EMAIL_IMAP_PROVIDER: 'icloud',
        MCP_HOST_BRIDGE_STATE: '',
      },
    });

    try {
      const toolsResult = await client.client.listTools();
      expect(toolsResult.tools).toHaveLength(18);
      expectAttachmentReadInputMetadata(toolsResult.tools);
    } finally {
      await client.close();
    }
  });
});
