import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { Client as GraphClient } from '@mindstone/mcp-server-microsoft-shared';
import { mswServer } from './fixtures/setup.js';
import {
  createMicrosoftConfigDir,
  createTestClient,
  type McpTestClient,
  type MicrosoftTestConfig,
} from './fixtures/mcp-test-client.js';

// The shared library bundles the Graph SDK since 0.1.2; load the copy the connector runs.
const requireFromShared = createRequire(createRequire(import.meta.url).resolve('@mindstone/mcp-server-microsoft-shared'));
const { Client } = requireFromShared('@microsoft/microsoft-graph-client') as { Client: typeof GraphClient };

// Every Graph request is recorded by its raw URL so the tests can assert the
// exact request target, and that a refused argument makes no request at all.
let graphUrls: string[] = [];

function recordAllGraphRequests(): void {
  mswServer.use(
    http.all('https://graph.microsoft.com/*', ({ request }) => {
      graphUrls.push(request.url);
      return HttpResponse.json({
        id: 'msg-1',
        conversationId: 'conv-1',
        subject: 'Subject',
        value: [],
      });
    }),
  );
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

interface ErrorEnvelope {
  ok: boolean;
  error: string;
  action_required: string;
  next_step?: string;
}

describe('microsoft-mail request targets', () => {
  let client: McpTestClient;
  let cfg: MicrosoftTestConfig;

  beforeAll(async () => {
    cfg = createMicrosoftConfigDir();
    client = await createTestClient({
      env: { MS_CLIENT_ID: 'mock-client-id', MS_CONFIG_DIR: cfg.configPath },
    });
  });

  beforeEach(() => {
    graphUrls = [];
    recordAllGraphRequests();
  });

  afterAll(async () => {
    if (client) await client.close();
    if (cfg) cfg.cleanup();
  });

  async function expectRefused(
    tool: string,
    args: Record<string, unknown>,
    field: string,
    hostileMarker: string,
  ): Promise<ErrorEnvelope> {
    const result = await client.callTool(tool, args);
    expect(graphUrls, `raw Graph requests made: ${graphUrls.join(', ')}`).toEqual([]);
    expect(result.isError).toBe(true);
    const json = result.json as ErrorEnvelope;
    expect(json.ok).toBe(false);
    expect(json.error).toContain(`"${field}"`);
    expect(json.error).not.toContain(hostileMarker);
    expect(json.action_required).not.toMatch(/authenticat/i);
    expect(json.next_step).toBeTruthy();
    return json;
  }

  // PidTagMessageFlags as Exchange Online returns them: delivered mail has 0x2 (unmodified),
  // sent copies do not (0x401 sent here, 0x411 uploaded by another client).
  const delivery = [{ id: 'Integer 0x0E07', value: '2' }];
  const sentCopy = [{ id: 'Integer 0x0E07', value: '1025' }];

  it.each(['Project launch', `Project's "launch" & review`, 'roj'])(
    'keeps one immutable watch ID across a mailbox folder move for %s',
    async (subject) => {
      const { tools } = await client.client.listTools();
      const watches = tools.filter(tool => tool._meta?.['watch/triggers']);
      expect(watches.map(tool => tool.name)).toEqual(['search_emails']);
      expect(watches[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      const metadata = watches[0]._meta?.['watch/triggers'] as {
        version: number;
        triggers: { arguments: Record<string, unknown> }[];
      };
      expect(metadata).toMatchObject({
        version: 1, triggers: [{
          id: 'email_subject', arguments: { subject_contains: '{subject}', immutable_ids: true, top: 100 },
          items: ['emails'], id_field: ['id'],
        }],
      });

      const immutableId = 'fixture/immutable+=';
      let folder = 'inbox';
      const searches: Array<{ prefer: string | null; params: Record<string, string> }> = [];
      const readIds: Array<{ id: string; prefer: string | null }> = [];
      const folderLookups: Array<{ folder: string; prefer: string | null; params: Record<string, string> }> = [];
      mswServer.use(
        http.get(/\/v1\.0\/me\/mailFolders\/[^/]+$/, ({ request }) => {
          const url = new URL(request.url);
          const folder = decodeURIComponent(url.pathname.split('/').at(-1)!);
          folderLookups.push({ folder, prefer: request.headers.get('Prefer'), params: Object.fromEntries(url.searchParams) });
          // A different ID on each read shows every read uses its own lookup, not a remembered one.
          const read = folderLookups.filter(lookup => lookup.folder === folder).length;
          return HttpResponse.json({ id: `folder/${folder}-${read}'s+=` });
        }),
        http.get(/\/v1\.0\/me\/messages$/, ({ request }) => {
          const prefer = request.headers.get('Prefer');
          searches.push({ prefer, params: Object.fromEntries(new URL(request.url).searchParams) });
          if (prefer === 'IdType="ImmutableId"') {
            const matchingSubject = subject === 'roj' ? 'Project update' : `Re: ${subject.toUpperCase()}`;
            return HttpResponse.json({ value: [
              { id: immutableId, subject: matchingSubject, parentFolderId: folder,
                isDraft: false, singleValueExtendedProperties: delivery },
              { id: 'self-received', subject: matchingSubject, parentFolderId: 'filed',
                isDraft: false, singleValueExtendedProperties: [{ id: 'iNtEgEr 0X0e07', value: '34' }] },
              { id: 'self-sent-copy', subject: matchingSubject, parentFolderId: 'sentitems',
                isDraft: false, singleValueExtendedProperties: sentCopy },
              { id: 'moved-sent-reply', subject: matchingSubject, parentFolderId: 'filed',
                isDraft: false, singleValueExtendedProperties: [{ id: 'Integer 0x0E07', value: '1041' }] },
              { id: 'draft', subject: matchingSubject, receivedDateTime: '2026-01-15T10:00:00Z',
                isDraft: true },
              { id: 'other-message', subject: 'Unrelated', isDraft: false,
                singleValueExtendedProperties: delivery },
            ] });
          }
          return HttpResponse.json({ value: [
            { id: `fixture-${folder}`, subject: `Re: ${subject.toUpperCase()}` },
            { id: 'other-message', subject: 'Launch project' },
          ] });
        }),
        http.post(/\/v1\.0\/me\/messages\/fixture-inbox\/move$/, async ({ request }) => {
          expect(await request.json()).toEqual({ destinationId: 'archive' });
          folder = 'archive';
          return HttpResponse.json({ id: 'fixture-archive', subject });
        }),
        http.get(/\/v1\.0\/me\/messages\/[^/]+(?:\/attachments)?$/, ({ request }) => {
          const parts = new URL(request.url).pathname.split('/');
          const id = decodeURIComponent(parts[4]);
          readIds.push({ id, prefer: request.headers.get('Prefer') });
          if (id !== immutableId) return new HttpResponse(null, { status: 404 });
          return HttpResponse.json(parts.at(-1) === 'attachments' ? { value: [] } : { id: 'fixture-archive' });
        }),
      );

      const watch = () => client.callTool('search_emails', { ...metadata.triggers[0].arguments, subject_contains: subject });
      const ordinary = () => client.callTool('search_emails', { query: 'subject:project' });
      expect((await ordinary()).json).toMatchObject({ emails: [{ id: 'fixture-inbox' }, { id: 'other-message' }] });
      expect((await watch()).json).toMatchObject({ hasMore: false, emails: [{ id: immutableId }, { id: 'self-received' }] });
      expect((await client.callTool('move_email', { id: 'fixture-inbox', destinationFolder: 'archive' })).isError).toBeFalsy();
      expect((await watch()).json).toMatchObject({ emails: [{ id: immutableId }, { id: 'self-received' }] });
      expect((await ordinary()).json).toMatchObject({ emails: [{ id: 'fixture-archive' }, { id: 'other-message' }] });
      const literal = subject.replaceAll("'", "''");
      for (const index of [1, 2]) {
        expect(searches[index]).toMatchObject({
          prefer: 'IdType="ImmutableId"',
          params: {
            $filter: `receivedDateTime ge 1900-01-01T00:00:00Z and isDraft eq false and contains(subject,'${literal}')` +
              ` and parentFolderId ne 'folder/junkemail-${index}''s+=' and parentFolderId ne 'folder/deleteditems-${index}''s+='`,
            $expand: "singleValueExtendedProperties($filter=id eq 'Integer 0x0E07')",
            $orderby: 'receivedDateTime desc',
            $select: 'id,subject,receivedDateTime,isDraft',
            $top: '100',
          },
        });
        expect(Object.keys(searches[index].params).sort()).toEqual(['$expand', '$filter', '$orderby', '$select', '$top']);
      }
      // Each watch read looks up Junk Email and Deleted Items, so a message there is left out
      // wherever it came from; the ordinary search looks up nothing.
      expect(folderLookups).toEqual([1, 2].flatMap(() => ['junkemail', 'deleteditems'].map(folder => ({
        folder, prefer: 'IdType="ImmutableId"', params: { $select: 'id' },
      }))));
      for (const index of [0, 3]) {
        expect(searches[index]).toMatchObject({
          prefer: null, params: {
            $search: '"subject:project"', $top: '25', $select: 'id,subject,from,receivedDateTime,bodyPreview,isRead',
          },
        });
        expect(Object.keys(searches[index].params).sort()).toEqual(['$search', '$select', '$top']);
      }
      expect((await client.callTool('get_email', { id: immutableId })).json).toMatchObject({ id: 'fixture-archive' });
      expect((await client.callTool('list_attachments', { id: immutableId })).json).toMatchObject({ attachments: [] });
      expect(readIds).toEqual([{ id: immutableId, prefer: null }, { id: immutableId, prefer: null }]);
    },
  );

  it('retains the source continuation after filtering a page with no eligible mail', async () => {
    const args = { subject_contains: 'Project update', immutable_ids: true };
    const pages = [
      { value: [
        { id: 'sent', subject: 'Project update', isDraft: false, singleValueExtendedProperties: sentCopy },
        { id: 'other', subject: 'Other', isDraft: false, singleValueExtendedProperties: delivery },
      ], '@odata.nextLink': 'https://example.com/next-page' },
      { value: [], '@odata.nextLink': 'https://example.com/next-page' },
      { value: [] },
    ];
    for (const [index, page] of pages.entries()) {
      mswServer.use(http.get(/\/v1\.0\/me\/messages$/, () => HttpResponse.json(page)));
      const result = await client.callTool('search_emails', args);
      expect(result.isError).toBeFalsy();
      expect(result.json).toEqual({ count: 0, emails: [], hasMore: index < 2 });
    }
  });

  it('refuses malformed watch pages and mixed search modes', async () => {
    const args = { subject_contains: 'Project update', immutable_ids: true };
    const mixed = await client.callTool('search_emails', { ...args, query: 'subject:other' });
    expect(mixed.isError).toBe(true);
    expect(graphUrls).toEqual([]);
    for (const page of [
      {},
      { value: [{ subject: 'Project update' }] },
      ...[
        ['String 0x0E07', '2'], ['Integer 0x0E08', '2'], ['Integer 0x0E07junk', '2'], ['Integer 0x0E07\n', '2'],
        ['Integer 0x0E07', 'AQID'], ['Integer 0x0E07', ''], ['Integer 0x0E07', '-2'],
        ['Integer 0x0E07', '4294967298'],
      ].map(([id, value]) => ({
        value: [{
          id: 'unexpected-property', subject: 'Project update', isDraft: false,
          singleValueExtendedProperties: [{ id, value }],
        }],
      })),
    ]) {
      mswServer.use(http.get(/\/v1\.0\/me\/messages$/, () => HttpResponse.json(page)));
      const result = await client.callTool('search_emails', args);
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ ok: false, error: expect.stringContaining('failed schema validation') });
    }
  });

  it('reports the same missing delivery evidence for omitted, null and empty properties', async () => {
    const args = { subject_contains: 'Project update', immutable_ids: true };
    for (const deliveryEvidence of [{}, { singleValueExtendedProperties: null }, { singleValueExtendedProperties: [] }]) {
      mswServer.use(http.get(/\/v1\.0\/me\/messages$/, () => HttpResponse.json({
        value: [{ id: 'unknown-direction', subject: 'Project update', isDraft: false, ...deliveryEvidence }],
      })));
      const result = await client.callTool('search_emails', args);
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({
        ok: false,
        error: expect.stringContaining('Microsoft Graph did not return delivery evidence for the received-mail check.'),
      });
    }
  });

  it.each([
    ['a refused lookup', 'junkemail', () => new HttpResponse(null, { status: 404 })],
    ['a lookup without an ID', 'junkemail', () => HttpResponse.json({ displayName: 'Junk Email' })],
    ['a refused second lookup', 'deleteditems', () => new HttpResponse(null, { status: 404 })],
  ])('fails the watch read on %s of a left-out folder instead of searching every folder', async (_name, failing, reply) => {
    let searched = false;
    mswServer.use(
      // The first matching handler answers, so the failing folder is listed first.
      http.get(new RegExp(`/v1\\.0/me/mailFolders/${failing}$`), reply),
      http.get(/\/v1\.0\/me\/mailFolders\/junkemail$/, () => HttpResponse.json({ id: 'folder/junkemail' })),
      http.get(/\/v1\.0\/me\/messages$/, () => {
        searched = true;
        return HttpResponse.json({ value: [] });
      }),
    );
    const result = await client.callTool('search_emails', { subject_contains: 'Project update', immutable_ids: true });
    expect(result.isError).toBe(true);
    expect(searched).toBe(false);
  });

  describe('hostile IDs are refused before any Graph request', () => {
    it.each([
      ['../../users/victim/messages/x', 'victim'],
      ['zzmarker?$select=body', 'zzmarker'],
      ['zzmarker#fragment', 'zzmarker'],
      ['%2e%2e', '%2e%2e'],
      ['../mail-dot-segment-marker', 'mail-dot-segment-marker'],
    ])('get_email id %j', async (id, marker) => {
      await expectRefused('get_email', { id }, 'id', marker);
    });

    it('delete_email permanent with a dot-segment id', async () => {
      await expectRefused('delete_email', { id: '../mail-delete-marker', permanent: true }, 'id', 'mail-delete-marker');
    });

    it('reply_to_email with a traversal id', async () => {
      await expectRefused(
        'reply_to_email',
        { id: '../../users/mail-reply-marker/messages/m1', body: 'hi' },
        'id',
        'mail-reply-marker',
      );
    });

    it('forward_email with a query-injecting id', async () => {
      await expectRefused(
        'forward_email',
        { id: 'mail-forward-marker?x=1', to: ['alice@example.com'] },
        'id',
        'mail-forward-marker',
      );
    });

    it('send_draft with a traversal id', async () => {
      await expectRefused('send_draft', { id: 'a/../../mail-send-draft-marker' }, 'id', 'mail-send-draft-marker');
    });

    it('list_attachments with a traversal id', async () => {
      await expectRefused('list_attachments', { id: '../mail-attachment-marker' }, 'id', 'mail-attachment-marker');
    });

    it('download_attachment with a dot-segment attachmentId', async () => {
      await expectRefused(
        'download_attachment',
        { id: 'AAMkAGI2', attachmentId: '../mail-download-marker' },
        'attachmentId',
        'mail-download-marker',
      );
    });

    it.each(['mark_email_read', 'set_email_flag', 'update_draft', 'move_email', 'create_reply_draft'])(
      '%s with a traversal id',
      async (tool) => {
        const extra: Record<string, Record<string, unknown>> = {
          set_email_flag: { flag: 'flagged' },
          update_draft: { subject: 'x' },
          move_email: { destinationFolder: 'inbox' },
        };
        const marker = `mail-${tool}-marker`;
        await expectRefused(tool, { id: `../${marker}`, ...(extra[tool] ?? {}) }, 'id', marker);
      },
    );

    it('get_conversation with a traversal id', async () => {
      await expectRefused('get_conversation', { id: '../mail-conversation-marker' }, 'id', 'mail-conversation-marker');
    });

    it('list_emails with a traversal folder', async () => {
      await expectRefused(
        'list_emails',
        { folder: '../../users/mail-folder-marker/mailFolders/inbox' },
        'folder',
        'mail-folder-marker',
      );
    });
  });

  describe('query values stay one parameter', () => {
    it('list_emails filter cannot add query keys', async () => {
      const filter = "isRead eq false&$select=body&$top=999";
      const result = await client.callTool('list_emails', { filter, top: 5 });
      expect(result.isError).not.toBe(true);
      expect(graphUrls).toHaveLength(1);
      const params = new URL(graphUrls[0]!).searchParams;
      expect(params.get('$filter')).toBe(filter);
      expect(params.getAll('$top')).toEqual(['5']);
      expect(params.get('$select')?.split(',')).not.toContain('body');
    });

    it('get_conversation keeps a percent-encoded quote inside the literal', async () => {
      const result = await client.callTool('get_conversation', {
        conversationId: 'conv-1%27 or true',
      });
      expect(result.isError).not.toBe(true);
      const params = new URL(graphUrls[0]!).searchParams;
      expect(params.get('$filter')).toBe("conversationId eq 'conv-1%27 or true'");
    });

    it('get_conversation cannot add query keys through conversationId', async () => {
      await client.callTool('get_conversation', { conversationId: 'conv-1&$top=999' });
      const params = new URL(graphUrls[0]!).searchParams;
      expect(params.get('$filter')).toBe("conversationId eq 'conv-1&$top=999'");
      expect(params.getAll('$top')).toEqual(['25']);
    });

    it('search_emails sends the query as one $search value', async () => {
      const query = 'budget&$select=body';
      const result = await client.callTool('search_emails', { query });
      expect(result.isError).not.toBe(true);
      const params = new URL(graphUrls[0]!).searchParams;
      expect(params.get('$search')).toBe(`"${query}"`);
      expect(params.get('$select')?.split(',')).not.toContain('body');
    });
  });

  describe('real IDs still reach the same resource', () => {
    it.each(['AAMkAGI2THVSAAA=', 'AAMk+AG/I2_x-y=', 'AQMkADAwATM0MDAAMS1iNTcwLWI2NTEtMDACLTAwCgBGAAAD'])(
      'get_email id %j',
      async (id) => {
        const result = await client.callTool('get_email', { id });
        expect(result.isError).not.toBe(true);
        expect(graphUrls).toHaveLength(1);
        expect(decodeURIComponent(pathOf(graphUrls[0]!))).toBe(`/v1.0/me/messages/${id}`);
      },
    );

    it('sends a Mail ID with reserved characters percent-encoded as one segment', async () => {
      await client.callTool('get_email', { id: 'AAMk+AG/I2_x-y=' });
      expect(pathOf(graphUrls[0]!)).toBe('/v1.0/me/messages/AAMk%2BAG%2FI2_x-y%3D');
    });

    it('download_attachment encodes both IDs', async () => {
      await client.callTool('download_attachment', { id: 'AAMk=', attachmentId: 'AAMkADA1+/=' });
      expect(pathOf(graphUrls[0]!)).toBe('/v1.0/me/messages/AAMk%3D/attachments/AAMkADA1%2B%2F%3D');
    });

    it.each([
      ['Inbox', 'inbox'],
      ['Sent Items', 'sentitems'],
      ['archive', 'archive'],
      ['Junk', 'junkemail'],
    ])('list_emails maps the well-known folder %j to %j', async (folder, wellKnown) => {
      await client.callTool('list_emails', { folder });
      expect(pathOf(graphUrls[0]!)).toBe(`/v1.0/me/mailFolders/${wellKnown}/messages`);
    });

    it.each([
      [{ value: [] }, false],
      [{ value: [], '@odata.nextLink': 'https://graph.microsoft.com/example' }, true],
      [{ value: [], '@odata.nextLink': '' }, null],
      [{}, null],
    ])('reports Sent Items completeness without exposing a page link (%j)', async (page, hasMore) => {
      mswServer.use(http.get('https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages', () => HttpResponse.json(page)));
      const result = await client.callTool('list_emails', { folder: 'sentitems' });
      if (hasMore === null) {
        expect(result.isError).toBe(true);
      } else {
        expect(result.json).toEqual({ count: 0, folder: 'sentitems', emails: [], hasMore });
      }
    });

    it('list_emails encodes a folder ID', async () => {
      await client.callTool('list_emails', { folder: 'AAMkAGI2folder=' });
      expect(decodeURIComponent(pathOf(graphUrls[0]!))).toBe(
        '/v1.0/me/mailFolders/AAMkAGI2folder=/messages',
      );
    });
  });
});

describe('Graph SDK query building (pinned)', () => {
  beforeEach(() => {
    graphUrls = [];
    recordAllGraphRequests();
  });

  it('does not encode .filter() or .search() values, so the connector must', async () => {
    const sdk = Client.init({ authProvider: (done) => done(null, 'test-token') });
    await sdk.api('/me/messages').filter('a eq 1&$select=body').search('"x&$top=9"').get();
    const params = new URL(graphUrls[0]!).searchParams;
    expect(params.get('$filter')).toBe('a eq 1');
    expect(params.get('$select')).toBe('body');
    expect(params.get('$top')).toBe('9"');
  });
});
