import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { NO_UNDECLARED_KEYS } from '../input-schema-meta.js';
import { withErrorHandling, escapeSOQL, sanitizeRecords, formatVendorErrors } from '../utils.js';
import { withConnection, isSessionExpiredError } from '../client.js';
import { ConnectorError, type SaveResult } from '../types.js';
import { wrapUntrusted } from '../untrusted-content.js';

const MAX_NOTE_LINKS = 150;

export function registerNoteTools(server: McpServer): void {
  server.registerTool(
    'salesforce_get_notes',
    {
      description: `Get notes attached to a record (ContentNote linked via ContentDocumentLink). Required: parent_id (Account, Contact, Opportunity, Case, Lead, or any record ID). Returns note Id, Title, TextPreview, CreatedDate, OwnerId; set include_body=true to also return the full note text. Max 200 (default: 50).`,
      inputSchema: z.object({
        parent_id: z.string().min(1).describe('Record ID the notes are attached to (required)'),
        include_body: z.boolean().optional().describe('Include full note body text (default: false — returns title and preview only)'),
        limit: z.number().int().min(1).max(200).optional().describe('Max results 1-200 (default: 50)'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      return withConnection(undefined, async (conn) => {
        const fields = ['Id', 'Title', 'TextPreview', 'CreatedDate', 'LastModifiedDate', 'OwnerId'];
        if (args.include_body) fields.push('Content');
        const limit = Math.min(Math.max(1, args.limit ?? 50), 200);
        // Salesforce refuses ContentDocumentLink as a semi-join inner select, so
        // read the links first. The cap keeps the IN list inside SOQL's WHERE
        // clause length limit.
        const links = z.object({
          records: z.array(z.object({ ContentDocumentId: z.string() })),
        }).parse(await conn.query(
          `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = '${escapeSOQL(args.parent_id)}' LIMIT ${MAX_NOTE_LINKS}`,
        ));
        if (links.records.length === 0) {
          return JSON.stringify({ ok: true, records: [], totalSize: 0 });
        }
        const noteIds = links.records.map((link) => `'${escapeSOQL(link.ContentDocumentId)}'`);
        const query =
          `SELECT ${fields.join(', ')} FROM ContentNote` +
          ` WHERE Id IN (${noteIds.join(', ')})` +
          ` ORDER BY CreatedDate DESC LIMIT ${limit}`;
        const result = await conn.query(query);
        // ContentNote.Content is base64-encoded UTF-8; decode it for the model.
        // The raw base64 is never returned — decode it when requested, drop it
        // otherwise.
        const records = (result.records as Record<string, unknown>[]).map((record) => {
          const { Content, ...rest } = record;
          if (args.include_body && typeof Content === 'string') {
            let body: string;
            try {
              body = Buffer.from(Content, 'base64').toString('utf8');
            } catch {
              body = Content;
            }
            return { ...rest, body };
          }
          return rest;
        });
        return JSON.stringify({ ok: true, records: sanitizeRecords(records, 'salesforce:get_notes:records'), totalSize: result.totalSize, ...(links.records.length === MAX_NOTE_LINKS ? { truncated: true } : {}) });
      });
    }),
  );

  server.registerTool(
    'salesforce_create_note',
    {
      description: `Create a note (ContentNote). Required: title, body. Optional: parent_id — a record ID to attach the note to (Account, Contact, Opportunity, Case, Lead, etc.).`,
      inputSchema: z.object({
        title: z.string().min(1).describe('Note title (required)'),
        body: z.string().min(1).describe('Note body text (required)'),
        parent_id: z.string().optional().describe('Record ID to attach the note to'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      return withConnection(undefined, async (conn) => {
        const noteResult = await conn.sobject('ContentNote').create({
          Title: args.title,
          Content: Buffer.from(args.body, 'utf8').toString('base64'),
        });
        if (!noteResult.success) throw new ConnectorError('Failed to create note', 'CREATE_ERROR', formatVendorErrors(noteResult.errors));

        let linkedTo: string | undefined;
        if (args.parent_id) {
          // jsforce throws (HttpApiError) when the link create is rejected — a
          // SaveResult with success:false only surfaces for non-error statuses.
          // Either way the note already exists at this point, and a failed link
          // must not leave an orphaned, unattached note behind.
          let linkResult: SaveResult | undefined;
          let linkError: unknown;
          try {
            linkResult = await conn.sobject('ContentDocumentLink').create({
              ContentDocumentId: noteResult.id,
              LinkedEntityId: args.parent_id,
              ShareType: 'V',
            }) as unknown as SaveResult;
          } catch (error) {
            // Session expiry is handled by withConnection — don't misreport it
            // as a link failure.
            if (isSessionExpiredError(error)) {
              throw error;
            }
            linkError = error;
          }
          if (linkError !== undefined || !linkResult?.success) {
            // Best-effort rollback; if the delete also fails, surface the
            // orphan Id so the caller can clean it up manually.
            let rolledBack = false;
            try {
              const deleteResult = await conn.sobject('ContentNote').destroy(noteResult.id) as unknown as SaveResult;
              rolledBack = deleteResult.success;
            } catch {
              // Fall through: the error below reports the orphan Id.
            }
            const linkDetail =
              linkError instanceof Error
                ? wrapUntrusted(linkError.message, 'salesforce:vendor_errors')
                : formatVendorErrors(linkResult?.errors);
            throw new ConnectorError(
              rolledBack
                ? 'Failed to attach the note to the parent record; the unattached note was rolled back'
                : 'Failed to attach the note to the parent record, and cleanup of the unattached note failed',
              'LINK_ERROR',
              rolledBack
                ? `Link error: ${linkDetail}`
                : `Delete the orphaned note manually (Id: ${noteResult.id}). Link error: ${linkDetail}`,
            );
          }
          linkedTo = args.parent_id;
        }

        return JSON.stringify({ ok: true, status: 'success', object: 'ContentNote', id: noteResult.id, title: args.title, ...(linkedTo ? { linked_to: linkedTo } : {}) });
      });
    }),
  );
}
