import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { z } from 'zod';
import type { Client, EmailMessage, MailFolder } from '@mindstone/mcp-server-microsoft-shared';
import { wrapUntrusted, wrapUntrustedJsonValues } from './untrusted-content.js';
import { graphIdSegment, graphQueryValue, odataStringLiteral } from './graph-request-target.js';
import { withGraphRetry } from './client.js';
import { abortableSignal, classifyGraphAuthFailure, extractCallerSignal, formatGenericGraphError, runWithSignal } from './utils.js';
import { jsonBytes, prepareOutgoing, withAttachmentSizeError, type OutgoingAttachments } from './inline-images.js';

function messageSegment(id: string): string {
  return graphIdSegment(id, 'id', 'list_emails');
}

// Graph response payloads are cast by the SDK; the tools added here validate
// the fields they consume with Zod at the boundary (planned tightening —
// pre-existing read tools still cast, tracked in the CHANGELOG).
const GraphAttachmentSchema = z
  .object({
    '@odata.type': z.string().optional(),
    id: z.string(),
    name: z.string().nullish(),
    contentType: z.string().nullish(),
    size: z.number().nullish(),
    isInline: z.boolean().nullish(),
  })
  .passthrough();

const GraphAttachmentListSchema = z
  .object({ value: z.array(GraphAttachmentSchema), '@odata.nextLink': z.string().optional() })
  .passthrough();

type GraphRequest = <T>(fn: (client: Client, signal: AbortSignal) => Promise<T>) => Promise<T>;

async function attachmentMetadata(request: GraphRequest, endpoint: string) {
  const attachments: z.infer<typeof GraphAttachmentSchema>[] = [];
  const seen = new Set<string>();
  const graphUrl = new URL(`https://graph.microsoft.com/v1.0${endpoint}`);
  let pageUrl = new URL(graphUrl);
  pageUrl.searchParams.set('$select', 'id,name,contentType,isInline,size');
  for (;;) {
    if (seen.has(pageUrl.href)) throw new Error('Microsoft Graph repeated an attachment page. Retry the attachment lookup.');
    seen.add(pageUrl.href);
    const page = GraphAttachmentListSchema.parse(await request((client, signal) =>
      client.api(pageUrl.href).options({ signal }).get(),
    ));
    attachments.push(...page.value);
    const next = page['@odata.nextLink'];
    if (!next) return attachments;
    // Graph may write the same collection as /users('…')/messages('…'), so only the origin is fixed.
    pageUrl = new URL(next, graphUrl);
    if (pageUrl.origin !== graphUrl.origin || pageUrl.username || pageUrl.password) {
      throw new Error('Microsoft Graph returned an unexpected attachment page link. Retry the attachment lookup.');
    }
  }
}

const GraphMessageMutationSchema = z
  .object({
    id: z.string(),
    subject: z.string().optional(),
    conversationId: z.string().optional(),
    isDraft: z.boolean().optional(),
    isRead: z.boolean().optional(),
    flag: z.object({ flagStatus: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

const GraphConversationIdSchema = z
  .object({ conversationId: z.string() })
  .passthrough();

const GraphConversationMessageSchema = z
  .object({
    id: z.string(),
    subject: z.string().optional(),
    from: z
      .object({
        emailAddress: z
          .object({ address: z.string().optional(), name: z.string().optional() })
          .passthrough(),
      })
      .passthrough()
      .optional(),
    receivedDateTime: z.string().optional(),
    bodyPreview: z.string().optional(),
    isRead: z.boolean().optional(),
    hasAttachments: z.boolean().optional(),
  })
  .passthrough();

const GraphConversationListSchema = z
  .object({ value: z.array(GraphConversationMessageSchema).default([]) })
  .passthrough();

const GraphMailFolderPageSchema = z.object({
  value: z.array(z.unknown()),
  '@odata.nextLink': z.string().min(1).optional(),
});

const AutomaticRepliesSettingSchema = z
  .object({
    status: z.enum(['disabled', 'alwaysEnabled', 'scheduled']).optional(),
    externalAudience: z.enum(['none', 'contactsOnly', 'all']).optional(),
    internalReplyMessage: z.string().optional(),
    externalReplyMessage: z.string().optional(),
    scheduledStartDateTime: z
      .object({ dateTime: z.string(), timeZone: z.string().optional() })
      .passthrough()
      .optional(),
    scheduledEndDateTime: z
      .object({ dateTime: z.string(), timeZone: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const WELL_KNOWN_FOLDERS: Record<string, string> = {
  inbox: 'inbox',
  'sent items': 'sentitems',
  sent: 'sentitems',
  'deleted items': 'deleteditems',
  trash: 'deleteditems',
  'junk email': 'junkemail',
  junk: 'junkemail',
  spam: 'junkemail',
  drafts: 'drafts',
  archive: 'archive',
  outbox: 'outbox',
};

export function resolveFolder(folder: string): string {
  const trimmed = folder.trim();
  return WELL_KNOWN_FOLDERS[trimmed.toLowerCase()] ?? trimmed;
}


function ensureArray(value: string | string[] | undefined): string[] | undefined {
  if (value == null) return undefined;
  return Array.isArray(value) ? value : [value];
}

export interface ListEmailsArgs {
  folder?: string;
  top?: number;
  filter?: string;
}

export async function listEmails(
  client: Client,
  args: ListEmailsArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const folder = resolveFolder(args.folder ?? 'Inbox');
  const top = Math.min(args.top ?? 25, 100);

  let endpoint = `/me/mailFolders/${graphIdSegment(folder, 'folder', 'list_folders')}/messages`;
  const queryParams: string[] = [
    `$top=${top}`,
    '$select=id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,importance',
  ];

  // Microsoft Graph rejects $filter combined with $orderby (HTTP 400
  // InefficientFilter), like the $search limitation noted in searchEmails.
  // With a filter present, results are sorted client-side below instead.
  if (args.filter) {
    // Caller-written OData, encoded whole so it stays one $filter value.
    queryParams.push(`$filter=${graphQueryValue(args.filter)}`);
  } else {
    queryParams.push('$orderby=receivedDateTime desc');
  }

  endpoint += '?' + queryParams.join('&');

  const { value, '@odata.nextLink': nextPage } = GraphMailFolderPageSchema.parse(
    await client.api(endpoint).options({ signal }).get(),
  );
  const emails = value as EmailMessage[];
  if (args.filter) {
    // Newest first, matching the $orderby the unfiltered path sends.
    emails.sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime));
  }

  const formatted = emails.map((email) => ({
    id: email.id,
    subject: wrapUntrusted(email.subject, 'microsoft-mail:list_emails:subject'),
    from: wrapUntrusted(email.from?.emailAddress?.address, 'microsoft-mail:list_emails:from'),
    fromName: wrapUntrusted(email.from?.emailAddress?.name, 'microsoft-mail:list_emails:fromName'),
    receivedAt: email.receivedDateTime,
    preview: wrapUntrusted(email.bodyPreview?.substring(0, 200), 'microsoft-mail:list_emails:preview'),
    isRead: email.isRead,
    hasAttachments: email.hasAttachments,
    importance: email.importance,
  }));

  return {
    count: formatted.length,
    folder,
    emails: formatted,
    hasMore: nextPage !== undefined,
  };
}

export interface GetEmailArgs {
  id: string;
}

export async function getEmail(
  client: Client,
  args: GetEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const email = await client
    .api(`/me/messages/${messageSegment(args.id)}`)
    .options({ signal })
    .select('id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,hasAttachments,importance')
    .get();

  return {
    id: email.id,
    subject: wrapUntrusted(email.subject, 'microsoft-mail:get_email:subject'),
    from: wrapUntrustedJsonValues(email.from?.emailAddress, 'microsoft-mail:get_email:from'),
    to: wrapUntrustedJsonValues(
      email.toRecipients?.map((r: { emailAddress?: unknown }) => r.emailAddress),
      'microsoft-mail:get_email:to',
    ),
    cc: wrapUntrustedJsonValues(
      email.ccRecipients?.map((r: { emailAddress?: unknown }) => r.emailAddress),
      'microsoft-mail:get_email:cc',
    ),
    receivedAt: email.receivedDateTime,
    body: wrapUntrusted(email.body?.content, 'microsoft-mail:get_email:body'),
    bodyType: email.body?.contentType,
    isRead: email.isRead,
    hasAttachments: email.hasAttachments,
    importance: email.importance,
  };
}

export interface SendEmailArgs extends OutgoingAttachments {
  to: string | string[];
  subject: string;
  body: string;
  cc?: string | string[];
  bcc?: string | string[];
  importance?: 'low' | 'normal' | 'high';
}

export async function sendEmail(
  client: Client,
  args: SendEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const toList = ensureArray(args.to) ?? [];
  const ccList = ensureArray(args.cc);
  const bccList = ensureArray(args.bcc);

  const message = {
    subject: args.subject,
    body: {
      contentType: args.body.includes('<') ? 'HTML' : 'Text',
      content: args.body,
    },
    toRecipients: toList.map((email) => ({
      emailAddress: { address: email },
    })),
    ccRecipients: ccList?.map((email) => ({
      emailAddress: { address: email },
    })),
    bccRecipients: bccList?.map((email) => ({
      emailAddress: { address: email },
    })),
    importance: args.importance ?? 'normal',
  };

  const outgoing = prepareOutgoing(args.body, args, jsonBytes({ message: { ...message, attachments: [] } }));
  message.body.content = outgoing.body!;
  await withAttachmentSizeError(() => client.api('/me/sendMail').options({ signal }).post({
    message: outgoing.attachments.length ? { ...message, attachments: outgoing.attachments } : message,
  }));

  return {
    success: true,
    message: `Email sent to ${toList.join(', ')}`,
  };
}

type SearchEmailsArgs = { top?: number } & ({ query: string } | { subjectContains: string });

// PidTagMessageFlags. In Exchange Online, as observed against a live mailbox, every delivered
// message carries "unmodified" (0x2) and the copy of the account's own mail kept in Sent Items
// never does, wherever either is filed later. A client that edits and saves a received message
// may clear the bit, so such a message can be missed. PidTagReceivedByEntryId is no help:
// Exchange Online returns it on sent copies too.
const MESSAGE_FLAGS = 'Integer 0x0E07';
const MESSAGE_FLAG_UNMODIFIED = 0x2;
// The property is a 32-bit integer; a larger value is malformed, not a flag set.
const MAX_UINT32 = 0xffffffff;

const WATCH_LEFT_OUT_FOLDERS = ['junkemail', 'deleteditems'] as const;
const MailFolderIdSchema = z.object({ id: z.string().min(1) });

const GraphWatchSearchResultSchema = z.object({
  '@odata.nextLink': z.string().min(1).optional(),
  value: z.array(z.object({
    id: z.string().min(1),
    subject: z.string(),
    receivedDateTime: z.string().optional(),
    isDraft: z.boolean(),
    singleValueExtendedProperties: z.array(z.object({
      id: z.string().regex(/^integer 0x[0-9a-f]+$/i)
        .refine(id => Number(id.split(' ')[1]) === 0x0e07),
      value: z.string().regex(/^\d+$/).refine(value => Number(value) <= MAX_UINT32),
    })).nullish(),
  })),
});

export async function searchEmails(
  client: Client,
  args: SearchEmailsArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const top = Math.min(args.top ?? 25, 100);

  const request = client
    .api('/me/messages')
    .options({ signal })
    .top(top);
  if ('subjectContains' in args) {
    // /me/messages reads every folder. Mail in Junk Email or Deleted Items is not mail the
    // person received to act on, so the watch leaves out mail directly in either folder. Folder
    // IDs are the same with or without the immutable-ID header; the header is kept so every
    // request in a watch read is made alike. A failed lookup fails the read rather than
    // searching every folder. Folders inside either one are not looked up: listing them all
    // could grow the filter without bound.
    const leftOut: string[] = [];
    for (const folder of WATCH_LEFT_OUT_FOLDERS) {
      leftOut.push(MailFolderIdSchema.parse(await client.api(`/me/mailFolders/${folder}`).options({ signal })
        .header('Prefer', 'IdType="ImmutableId"').select('id').get()).id);
    }
    // Graph requires the sort property to appear first in a combined filter. It refuses
    // "receivedDateTime ne null" ("The specified date isn't valid"), so the clause is a bound
    // that no message falls outside.
    const filter = graphQueryValue('receivedDateTime ge 1900-01-01T00:00:00Z and isDraft eq false and contains(subject,') +
      odataStringLiteral(args.subjectContains) + ')' +
      leftOut.map(id => graphQueryValue(' and parentFolderId ne ') + odataStringLiteral(id)).join('');
    const response = await request.header('Prefer', 'IdType="ImmutableId"')
      .select('id,subject,receivedDateTime,isDraft')
      .expand(graphQueryValue(`singleValueExtendedProperties($filter=id eq '${MESSAGE_FLAGS}')`))
      .filter(filter).orderby('receivedDateTime desc').get();
    const page = GraphWatchSearchResultSchema.parse(response);
    const subject = args.subjectContains.toLowerCase();
    const emails = page.value.flatMap(email => {
      if (email.isDraft || !email.subject.toLowerCase().includes(subject)) return [];
      // Every message has flags, so their absence means Graph left them out.
      const flags = email.singleValueExtendedProperties?.[0];
      if (flags === undefined) {
        throw new Error('Microsoft Graph did not return delivery evidence for the received-mail check.');
      }
      return (Number(flags.value) & MESSAGE_FLAG_UNMODIFIED) !== 0 ? [{
        id: email.id,
        subject: wrapUntrusted(email.subject, 'microsoft-mail:search_emails:subject'),
        receivedAt: email.receivedDateTime,
      }] : [];
    });
    return { count: emails.length, emails, hasMore: page['@odata.nextLink'] !== undefined };
  }

  // Graph sorts $search results by date and disallows $orderby with $search.
  const response = await request.select('id,subject,from,receivedDateTime,bodyPreview,isRead')
    .search(graphQueryValue(`"${args.query}"`)).get();
  const emails: EmailMessage[] = response.value ?? [];

  const formatted = emails.map((email) => ({
    id: email.id,
    subject: wrapUntrusted(email.subject, 'microsoft-mail:search_emails:subject'),
    from: wrapUntrusted(email.from?.emailAddress?.address, 'microsoft-mail:search_emails:from'),
    receivedAt: email.receivedDateTime,
    preview: wrapUntrusted(email.bodyPreview?.substring(0, 200), 'microsoft-mail:search_emails:preview'),
    isRead: email.isRead,
  }));

  return {
    query: args.query,
    count: formatted.length,
    emails: formatted,
    hasMore: response['@odata.nextLink'] !== undefined,
  };
}

export interface ReplyToEmailArgs {
  id: string;
  body: string;
  replyAll?: boolean;
}

export async function replyToEmail(
  client: Client,
  args: ReplyToEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = args.replyAll
    ? `/me/messages/${messageSegment(args.id)}/replyAll`
    : `/me/messages/${messageSegment(args.id)}/reply`;

  await client.api(endpoint).options({ signal }).post({
    comment: args.body,
  });

  return {
    success: true,
    message: args.replyAll ? 'Reply sent to all recipients' : 'Reply sent',
  };
}

export interface ForwardEmailArgs {
  id: string;
  to: string | string[];
  comment?: string;
}

export async function forwardEmail(
  client: Client,
  args: ForwardEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const toList = ensureArray(args.to) ?? [];

  await client.api(`/me/messages/${messageSegment(args.id)}/forward`).options({ signal }).post({
    comment: args.comment ?? '',
    toRecipients: toList.map((email) => ({
      emailAddress: { address: email },
    })),
  });

  return {
    success: true,
    message: `Email forwarded to ${toList.join(', ')}`,
  };
}

export interface DeleteEmailArgs {
  id: string;
  permanent?: boolean;
}

export async function deleteEmail(
  client: Client,
  args: DeleteEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  if (args.permanent) {
    await client.api(`/me/messages/${messageSegment(args.id)}`).options({ signal }).delete();
    return { success: true, message: 'Email deleted' };
  }

  await client.api(`/me/messages/${messageSegment(args.id)}/move`).options({ signal }).post({
    destinationId: 'deleteditems',
  });

  return { success: true, message: 'Email moved to Deleted Items' };
}

export interface ListFoldersArgs {
  includeHidden?: boolean;
}

export async function listFolders(
  client: Client,
  args: ListFoldersArgs,
  signal: AbortSignal,
): Promise<unknown> {
  let endpoint = '/me/mailFolders';
  if (!args.includeHidden) {
    endpoint += '?$filter=isHidden eq false';
  }

  const response = await client.api(endpoint).options({ signal }).get();
  const folders: MailFolder[] = response.value ?? [];

  const formatted = folders.map((folder) => ({
    id: folder.id,
    name: wrapUntrusted(folder.displayName, 'microsoft-mail:list_folders:name'),
    totalItems: folder.totalItemCount,
    unreadItems: folder.unreadItemCount,
    childFolders: folder.childFolderCount,
  }));

  return {
    count: formatted.length,
    folders: formatted,
  };
}

export interface MoveEmailArgs {
  id: string;
  destinationFolder: string;
}

export async function moveEmail(
  client: Client,
  args: MoveEmailArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const folderId = resolveFolder(args.destinationFolder);

  await client.api(`/me/messages/${messageSegment(args.id)}/move`).options({ signal }).post({
    destinationId: folderId,
  });

  return {
    success: true,
    message: `Email moved to ${args.destinationFolder}`,
  };
}

export interface CreateReplyDraftArgs {
  id: string;
  body?: string;
  replyAll?: boolean;
}

export async function createReplyDraft(
  client: Client,
  args: CreateReplyDraftArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = args.replyAll
    ? `/me/messages/${messageSegment(args.id)}/createReplyAll`
    : `/me/messages/${messageSegment(args.id)}/createReply`;

  const requestBody: Record<string, unknown> = {};
  if (args.body) {
    requestBody.message = {
      body: {
        contentType: args.body.includes('<') ? 'HTML' : 'Text',
        content: args.body,
      },
    };
  }

  const response = await client.api(endpoint).options({ signal }).post(requestBody);

  return {
    success: true,
    draftId: response.id,
    conversationId: response.conversationId,
    subject: wrapUntrusted(response.subject, 'microsoft-mail:create_reply_draft:subject'),
    message: `Reply draft created${args.replyAll ? ' (reply-all)' : ''}. Open Outlook to review and send.`,
  };
}

export interface CreateDraftArgs extends OutgoingAttachments {
  to?: string | string[];
  subject: string;
  body: string;
  cc?: string | string[];
  bcc?: string | string[];
}

export async function createDraft(
  client: Client,
  args: CreateDraftArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const toList = ensureArray(args.to);
  const ccList = ensureArray(args.cc);
  const bccList = ensureArray(args.bcc);

  const draft = {
    subject: args.subject,
    body: {
      contentType: args.body.includes('<') ? 'HTML' : 'Text',
      content: args.body,
    },
    toRecipients: toList?.map((email) => ({
      emailAddress: { address: email },
    })),
    ccRecipients: ccList?.map((email) => ({
      emailAddress: { address: email },
    })),
    bccRecipients: bccList?.map((email) => ({
      emailAddress: { address: email },
    })),
  };

  const outgoing = prepareOutgoing(args.body, args, jsonBytes({ ...draft, attachments: [] }));
  draft.body.content = outgoing.body!;
  const response = await withAttachmentSizeError(() => client.api('/me/messages').options({ signal }).post(
    outgoing.attachments.length ? { ...draft, attachments: outgoing.attachments } : draft,
  ));
  const created = GraphMessageMutationSchema.parse(response);

  return {
    success: true,
    draftId: created.id,
    message: 'Draft created successfully',
  };
}

export interface ListAttachmentsArgs {
  id: string;
}

export async function listAttachments(
  client: Client,
  args: ListAttachmentsArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const metadata = await attachmentMetadata(
    (fn) => fn(client, signal),
    `/me/messages/${messageSegment(args.id)}/attachments`,
  );
  const attachments = metadata.map((attachment) => ({
    id: attachment.id,
    name: wrapUntrusted(attachment.name, 'microsoft-mail:list_attachments:name'),
    contentType: wrapUntrusted(attachment.contentType, 'microsoft-mail:list_attachments:contentType'),
    size: attachment.size ?? undefined,
    isInline: attachment.isInline ?? undefined,
    type: wrapUntrusted(
      attachment['@odata.type']?.replace('#microsoft.graph.', ''),
      'microsoft-mail:list_attachments:type',
    ),
  }));

  return {
    messageId: args.id,
    count: attachments.length,
    attachments,
  };
}

// Mail attachment bodies can be large. The download path fetches metadata
// without contentBytes and streams the bytes from the $value endpoint with
// this hard cap, so an oversized response is cut off before it is fully
// materialized in memory.
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// Attachment metadata ($select'ed to a handful of small fields) is tiny;
// 1 MB is orders of magnitude above any legitimate payload while still
// bounding what a noncompliant response can make the connector buffer.
const MAX_METADATA_BYTES = 1024 * 1024;

// Error response bodies are small; this bounds the drain of a non-2xx stream
// body (see getStreamDrainingErrorBody) so a noncompliant error response
// cannot make the connector buffer unbounded text either.
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * Fetch a raw content stream, normalizing any non-2xx failure first. The
 * Graph SDK's getStream() throws an error whose `body` is the *unread
 * response stream*, not a string: downstream formatting then degrades
 * (upstream detail is lost, a 403 surfaces with an empty envelope) and the
 * body stream is left undrained, holding a socket. Read the body with a hard
 * cap, destroy the stream, and replace `body` with its text so the standard
 * error classification sees the real upstream payload.
 */
async function getStreamDrainingErrorBody(
  client: Client,
  apiPath: string,
  signal: AbortSignal,
  select?: string,
) {
  try {
    const request = client.api(apiPath).options({ signal });
    if (select !== undefined) request.select(select);
    return await request.getStream();
  } catch (err) {
    if (err && typeof err === 'object') {
      const graphErr = err as { body?: unknown };
      const body = graphErr.body;
      const isStream =
        body instanceof Readable ||
        (body != null &&
          typeof body === 'object' &&
          typeof (body as { getReader?: unknown }).getReader === 'function');
      if (isStream) {
        try {
          // readStreamWithCap destroys the stream if the cap is exceeded; a
          // fully-read body is drained by consumption.
          const text = await readStreamWithCap(body, MAX_ERROR_BODY_BYTES, () => new Error('cap'));
          graphErr.body = text.toString('utf8');
        } catch {
          // A body that cannot be read degrades exactly as before: the error
          // still surfaces, just without upstream detail.
          graphErr.body = undefined;
        }
      }
    }
    throw err;
  }
}

/** Longest saved file name, in UTF-8 bytes: under the common 255-byte limit. */
const MAX_ATTACHMENT_FILENAME_BYTES = 200;

/**
 * Reject anything that is not a plain filename before it is joined onto the
 * attachment directory (same rule family as the other file-writing
 * connectors: no separators, no `..`, no dotfiles, no NUL), then clean what
 * is left: the name is sender-authored and reaches the model unenveloped in
 * `savedTo`, so control characters (line breaks included) and angle brackets
 * become `_`, and the name is shortened to MAX_ATTACHMENT_FILENAME_BYTES,
 * keeping its extension, so a long name still saves (invariant #6).
 */
function sanitizeAttachmentFilename(name: string): string {
  if (name.trim().length === 0) {
    throw new Error('Invalid attachment filename: must not be empty');
  }
  if (name.includes('\0')) {
    throw new Error('Invalid attachment filename: must not contain NUL bytes');
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new Error('Invalid attachment filename: must not contain path separators');
  }
  if (name.includes('..')) {
    throw new Error(`Invalid attachment filename: must not contain '..'`);
  }
  if (name.startsWith('.')) {
    throw new Error('Invalid attachment filename: must not start with a dot');
  }
  const basename = path.basename(name);
  if (basename !== name || basename === '.' || basename === '..') {
    throw new Error('Invalid attachment filename: must be a plain filename');
  }
  const cleaned = basename.replace(/[\p{Cc}\u2028\u2029<>]/gu, '_');
  if (Buffer.byteLength(cleaned) <= MAX_ATTACHMENT_FILENAME_BYTES) return cleaned;
  const extension = path.extname(cleaned);
  const keptExtension = Buffer.byteLength(extension) <= 50 ? extension : '';
  // One pass over whole code points, stopping at the byte budget.
  const budget = MAX_ATTACHMENT_FILENAME_BYTES - Buffer.byteLength(keptExtension);
  let stem = '';
  let used = 0;
  for (const char of cleaned.slice(0, cleaned.length - keptExtension.length)) {
    used += Buffer.byteLength(char);
    if (used > budget) break;
    stem += char;
  }
  // A cut can leave a trailing dot or space, which Windows drops from names.
  return stem.replace(/[. ]+$/, '') + keptExtension;
}

/**
 * The validated attachment-download target: the canonical (symlink-resolved)
 * workspace root every attachment write must stay contained in. It is the
 * only path component trusted at write time — see writeFileExclusive.
 */
export interface AttachmentDirTarget {
  root: string;
}

/**
 * Resolve the root attachments are saved under, honouring the repo's
 * file-write invariant: the download root is `MCP_WORKSPACE_PATH` (or
 * `os.tmpdir()` when unset), canonicalised (symlinks resolved) so the
 * containment anchor is the real directory, never a symlinked alias, and a
 * nonexistent or unresolvable root fails closed before any content is
 * written. This is the intent-validation gate — it decides WHERE downloads
 * may land; it deliberately returns no user-visible pathname to write to
 * (see writeFileExclusive).
 *
 * Exported for tests (the guard below is exercised directly).
 */
export async function resolveAttachmentDir(): Promise<AttachmentDirTarget> {
  const root = process.env.MCP_WORKSPACE_PATH || os.tmpdir();
  return { root: await fs.realpath(root) };
}

/**
 * Write `content` as `filename` inside a fresh, unpredictable staging
 * directory created atomically with `fs.mkdtemp` directly under the
 * canonical download root (mode 0700), and report the real path of the
 * saved file.
 *
 * No validated user-visible pathname is ever opened: the connector invents
 * the staging directory name, so there is no pre-existing pathname for a
 * local attacker to pre-plant, rename, or symlink-swap between validation
 * and the write syscall — the parent-directory check-then-use (TOCTOU) race
 * that a "validate a directory, then open a path inside it" scheme leaves
 * open is removed by construction, with no descriptor-relative APIs, on
 * every platform. The only path component trusted at write time is the
 * canonical workspace root itself, which a principal whose write access is
 * scoped to the workspace's contents cannot swap out.
 *
 * The file is created with O_CREAT|O_EXCL ('wx', mode 0600) and fstat-checked
 * to be a regular file, so even a same-named entry planted inside the fresh
 * staging directory is never written through. A same-named file anywhere
 * else is simply never touched: overwrite is impossible by construction.
 *
 * On failure the whole staging directory is removed, so a rejected write
 * leaves no residue.
 *
 * Exported for tests.
 */
export async function writeFileExclusive(
  target: AttachmentDirTarget,
  filename: string,
  content: Buffer,
): Promise<string> {
  const stagingDir = await fs.mkdtemp(path.join(target.root, 'microsoft-mail-attachment-'));
  const fullPath = path.join(stagingDir, filename);
  // The filename is separator-free, but keep the canonical containment
  // check so a future refactor cannot silently weaken the boundary.
  const relative = path.relative(stagingDir, fullPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw new Error('Resolved attachment path escaped the staging directory');
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(fullPath, 'wx', 0o600);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('Attachment path does not resolve to a regular file');
    }
    await handle.writeFile(content);
    return fullPath;
  } catch (err) {
    // We created the staging directory, so it is safe — and required — to
    // remove it whole; the write must not leave partial residue behind.
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    // A filesystem error quotes the path, which holds the sender-authored
    // file name, so its text reaches the model only enveloped (invariant #6).
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not save the attachment: ${wrapUntrusted(detail, 'microsoft-mail:download_attachment:save-error')}`,
      { cause: err },
    );
  } finally {
    await handle?.close();
  }
}

/**
 * Read a response body stream with a hard byte cap, aborting the stream the
 * moment the cap is exceeded. Buffered retention stays bounded (the cap plus
 * at most one in-flight delivered chunk, which may itself exceed the cap),
 * so a malicious or unexpectedly large Graph response cannot exhaust
 * connector memory. Handles both Node Readable (node-fetch) and web
 * ReadableStream (undici/native fetch) bodies.
 */
async function readStreamWithCap(
  body: unknown,
  maxBytes: number,
  onExceeded: () => Error,
): Promise<Buffer> {
  const readable =
    body instanceof Readable
      ? body
      : body && typeof (body as { getReader?: unknown }).getReader === 'function'
        ? Readable.fromWeb(body as WebReadableStream<Uint8Array>)
        : null;
  if (!readable) {
    throw new Error('Attachment download returned no readable content stream.');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of readable) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) throw onExceeded();
      chunks.push(buf);
    }
  } catch (err) {
    readable.destroy();
    throw err;
  }
  return Buffer.concat(chunks);
}

export interface DownloadAttachmentArgs {
  id: string;
  attachmentId: string;
}

export async function downloadAttachment(
  client: Client,
  args: DownloadAttachmentArgs,
  signal: AbortSignal,
): Promise<unknown> {
  // Fetch metadata first, explicitly excluding contentBytes, and read it
  // through the same kind of hard byte cap as the content path: $select asks
  // Graph to omit contentBytes but is not a transport limit, so a
  // noncompliant or compromised response could otherwise materialize an
  // unbounded JSON document before Zod runs. The bytes themselves are
  // streamed (and capped) below via the $value endpoint instead of an
  // unbounded inline base64 JSON.
  // $select must explicitly request @odata.type: the not-a-file-attachment
  // guard below reads that annotation, and a server that omits it under the
  // default projection would silently fail the guard open.
  const metaBody = await getStreamDrainingErrorBody(
    client,
    `/me/messages/${messageSegment(args.id)}/attachments/${graphIdSegment(args.attachmentId, 'attachmentId', 'list_attachments')}`,
    signal,
    'id,name,contentType,size,isInline,@odata.type',
  );
  const metaBuffer = await readStreamWithCap(
    metaBody,
    MAX_METADATA_BYTES,
    () => new Error('Attachment metadata response exceeded the 1 MB limit.'),
  );
  let metaResponse: unknown;
  try {
    metaResponse = JSON.parse(metaBuffer.toString('utf8'));
  } catch {
    // Never surface the raw parse error: Node embeds an excerpt of the
    // (upstream-controlled) body in SyntaxError messages.
    throw new Error('Attachment metadata response was not valid JSON.');
  }
  const attachment = GraphAttachmentSchema.parse(metaResponse);

  // The attachment name is attacker-controlled; every error path below must
  // carry it inside an untrusted-content envelope (invariant #6), never raw.
  const displayName =
    wrapUntrusted(attachment.name, 'microsoft-mail:download_attachment:name') ??
    args.attachmentId;
  const sizeLimitMessage = `Attachment "${displayName}" exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB download limit.`;

  if (attachment['@odata.type'] && !attachment['@odata.type'].endsWith('fileAttachment')) {
    // The upstream @odata.type is an unconstrained string (see the schema) and
    // just as attacker-controlled as the name — envelope it too.
    const displayType = wrapUntrusted(
      attachment['@odata.type'].replace('#microsoft.graph.', ''),
      'microsoft-mail:download_attachment:type',
    );
    throw new Error(
      `Attachment "${displayName}" is not a file attachment ` +
        `(${displayType}); inline download is not ` +
        'supported for embedded-message or reference attachments. Open the message in Outlook to access it.',
    );
  }

  // Reject non-plain filenames before any content is fetched or written.
  const filename = sanitizeAttachmentFilename(attachment.name?.trim() || 'attachment');

  // Cheap early reject on the declared size so oversized attachments fail
  // without a content fetch; the streaming cap below is the hard guard for a
  // server that understates it.
  if (typeof attachment.size === 'number' && attachment.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(sizeLimitMessage);
  }

  const body = await getStreamDrainingErrorBody(
    client,
    `/me/messages/${messageSegment(args.id)}/attachments/${graphIdSegment(args.attachmentId, 'attachmentId', 'list_attachments')}/$value`,
    signal,
  );
  const content = await readStreamWithCap(body, MAX_ATTACHMENT_BYTES, () => new Error(sizeLimitMessage));

  const target = await resolveAttachmentDir();
  const fullPath = await writeFileExclusive(target, filename, content);
  return {
    success: true,
    messageId: args.id,
    attachmentId: attachment.id,
    name: wrapUntrusted(attachment.name, 'microsoft-mail:download_attachment:name'),
    contentType: wrapUntrusted(attachment.contentType, 'microsoft-mail:download_attachment:contentType'),
    size: content.byteLength,
    // `savedTo` stays the real path — the host needs it to open the file. The
    // human-facing message names only the connector-invented directory: the
    // file name is attacker-authored prose that the sanitizer constrains
    // lexically but cannot neutralize, so it must not be echoed as trusted
    // text next to the enveloped `name` above (invariant #6).
    savedTo: fullPath,
    message: `Attachment saved in ${path.dirname(fullPath)}`,
  };
}

export interface SendDraftArgs {
  id: string;
}

export async function sendDraft(
  client: Client,
  args: SendDraftArgs,
  signal: AbortSignal,
): Promise<unknown> {
  await client.api(`/me/messages/${messageSegment(args.id)}/send`).options({ signal }).post({});

  return {
    success: true,
    message: 'Draft sent',
  };
}

export interface UpdateDraftArgs extends OutgoingAttachments {
  id: string;
  to?: string | string[];
  cc?: string | string[];
  subject?: string;
  body?: string;
  importance?: 'low' | 'normal' | 'high';
}

export async function updateDraft(
  args: UpdateDraftArgs,
  extra: unknown,
) {
  const endpoint = `/me/messages/${messageSegment(args.id)}`;
  const attachmentEndpoint = `${endpoint}/attachments`;
  const signal = abortableSignal(extractCallerSignal(extra));
  const request: GraphRequest = (fn) => {
    signal.throwIfAborted();
    return runWithSignal(withGraphRetry(fn, signal), signal);
  };
  const toList = ensureArray(args.to);
  const ccList = ensureArray(args.cc);

  const patch: Record<string, unknown> = {};
  if (args.subject !== undefined) patch.subject = args.subject;
  if (args.body !== undefined) {
    patch.body = {
      contentType: args.body.includes('<') ? 'HTML' : 'Text',
      content: args.body,
    };
  }
  if (toList !== undefined) {
    patch.toRecipients = toList.map((email) => ({ emailAddress: { address: email } }));
  }
  if (ccList !== undefined) {
    patch.ccRecipients = ccList.map((email) => ({ emailAddress: { address: email } }));
  }
  if (args.importance !== undefined) patch.importance = args.importance;

  const outgoing = prepareOutgoing(args.body, args, jsonBytes(patch));
  if (patch.body) patch.body = { ...patch.body, content: outgoing.body };

  // Microsoft documents adding a file to any message, not only a draft, so check first.
  if (outgoing.attachments.length) {
    const response = await request((client, signal) => client.api(endpoint).select('isDraft').options({ signal }).get());
    if (!z.object({ isDraft: z.boolean() }).parse(response).isDraft) {
      return {
        success: false as const,
        error: 'This message is not a draft, so nothing was changed.',
        action_required: 'Use the draftId from create_draft or create_reply_draft. If that draft was already sent, create a new one.',
      };
    }
  }

  let uploaded = 0;
  let patched = false;
  let updated: z.infer<typeof GraphMessageMutationSchema> = { id: args.id };
  try {
    await withAttachmentSizeError(async () => {
      for (const file of outgoing.attachments) {
        await request((client, signal) => client.api(attachmentEndpoint).options({ signal }).post(file));
        uploaded++;
      }
      if (Object.keys(patch).length) {
        const response = await request((client, signal) => client.api(endpoint).options({ signal }).patch(patch));
        patched = true;
        updated = GraphMessageMutationSchema.parse(response);
      }
    });
  } catch (error) {
    const signIn = classifyGraphAuthFailure(error);
    if (!uploaded && !patched && signIn) throw error;
    if (!outgoing.attachments.length) throw error;
    const bodyUpdate = patched ? 'The draft fields were updated.'
      : uploaded < outgoing.attachments.length ? 'The draft fields were left alone.'
      : 'The draft field update could not be confirmed.';
    // Signing in again does not lift a missing permission or a tenant block.
    const reconnect = signIn !== null && signIn !== 'consent_required' && signIn !== 'tenant_blocked';
    const detail = reconnect ? 'Microsoft needs a new sign-in.' : formatGenericGraphError(error);
    return {
      success: false as const,
      error: `${uploaded} of ${outgoing.attachments.length} new attachments were confirmed uploaded. ${bodyUpdate} ${detail}`,
      action_required: (reconnect ? 'Reconnect the Microsoft account first. ' : '') +
        'Inspect the draft in Outlook before retrying. Keep any attachments already present and retry only the changes still needed.',
    };
  }

  return {
    success: true as const,
    draftId: updated.id,
    subject: wrapUntrusted(updated.subject, 'microsoft-mail:update_draft:subject'),
    message: 'Draft updated',
  };
}

export interface MarkEmailReadArgs {
  id: string;
  isRead?: boolean;
}

export async function markEmailRead(
  client: Client,
  args: MarkEmailReadArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const isRead = args.isRead ?? true;

  const response = await client
    .api(`/me/messages/${messageSegment(args.id)}`)
    .options({ signal })
    .patch({ isRead });
  const updated = GraphMessageMutationSchema.parse(response);

  return {
    success: true,
    id: updated.id,
    isRead: updated.isRead ?? isRead,
    message: isRead ? 'Email marked as read' : 'Email marked as unread',
  };
}

export interface SetEmailFlagArgs {
  id: string;
  flag: 'flagged' | 'complete' | 'notFlagged';
}

export async function setEmailFlag(
  client: Client,
  args: SetEmailFlagArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await client
    .api(`/me/messages/${messageSegment(args.id)}`)
    .options({ signal })
    .patch({ flag: { flagStatus: args.flag } });
  const updated = GraphMessageMutationSchema.parse(response);

  const messages: Record<SetEmailFlagArgs['flag'], string> = {
    flagged: 'Email flagged for follow-up',
    complete: 'Email follow-up flag marked complete',
    notFlagged: 'Email follow-up flag cleared',
  };

  return {
    success: true,
    id: updated.id,
    flag: updated.flag?.flagStatus ?? args.flag,
    message: messages[args.flag],
  };
}

export interface GetConversationArgs {
  id?: string;
  conversationId?: string;
  top?: number;
}

export async function getConversation(
  client: Client,
  args: GetConversationArgs,
  signal: AbortSignal,
): Promise<unknown> {
  let conversationId = args.conversationId;
  if (!conversationId && args.id) {
    const message = await client
      .api(`/me/messages/${messageSegment(args.id)}`)
      .options({ signal })
      .select('conversationId')
      .get();
    conversationId = GraphConversationIdSchema.parse(message).conversationId;
  }
  if (!conversationId) {
    throw new Error('A message id or conversationId is required to load a conversation.');
  }

  const top = Math.min(args.top ?? 25, 100);
  // Microsoft Graph rejects $filter combined with $orderby (HTTP 400
  // InefficientFilter), like the $search limitation noted in searchEmails.
  // The conversation is sorted client-side below, oldest first.
  const endpoint =
    '/me/messages?' +
    [
      `$filter=${graphQueryValue('conversationId eq ')}${odataStringLiteral(conversationId)}`,
      `$top=${top}`,
      '$select=id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments',
    ].join('&');

  const response = await client.api(endpoint).options({ signal }).get();
  const parsed = GraphConversationListSchema.parse(response);

  const formatted = [...parsed.value]
    .sort((a, b) => (a.receivedDateTime ?? '').localeCompare(b.receivedDateTime ?? ''))
    .map((email) => ({
      id: email.id,
      subject: wrapUntrusted(email.subject, 'microsoft-mail:get_conversation:subject'),
      from: wrapUntrusted(
        email.from?.emailAddress?.address,
        'microsoft-mail:get_conversation:from',
      ),
      fromName: wrapUntrusted(
        email.from?.emailAddress?.name,
        'microsoft-mail:get_conversation:fromName',
      ),
      receivedAt: email.receivedDateTime,
      preview: wrapUntrusted(
        email.bodyPreview?.substring(0, 200),
        'microsoft-mail:get_conversation:preview',
      ),
      isRead: email.isRead,
      hasAttachments: email.hasAttachments,
    }));

  return {
    conversationId,
    count: formatted.length,
    messages: formatted,
  };
}

export async function getAutomaticReplies(
  client: Client,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await client
    .api('/me/mailboxSettings/automaticRepliesSetting')
    .options({ signal })
    .get();
  const settings = AutomaticRepliesSettingSchema.parse(response);

  return {
    status: settings.status,
    externalAudience: settings.externalAudience,
    internalReplyMessage: wrapUntrusted(
      settings.internalReplyMessage,
      'microsoft-mail:get_automatic_replies:internalReplyMessage',
    ),
    externalReplyMessage: wrapUntrusted(
      settings.externalReplyMessage,
      'microsoft-mail:get_automatic_replies:externalReplyMessage',
    ),
    scheduledStart: settings.scheduledStartDateTime?.dateTime,
    scheduledEnd: settings.scheduledEndDateTime?.dateTime,
  };
}

export interface SetAutomaticRepliesArgs {
  status: 'disabled' | 'alwaysEnabled' | 'scheduled';
  internalReplyMessage?: string;
  externalReplyMessage?: string;
  externalAudience?: 'none' | 'contactsOnly' | 'all';
  scheduledStart?: string;
  scheduledEnd?: string;
}

// ISO 8601 date-time, with or without an explicit offset/"Z" suffix. A
// zone-less value is documented (and treated) as UTC below.
const ISO_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;

function normalizeScheduledDateTime(value: string, field: string): string {
  const trimmed = value.trim();
  const guidance =
    `Invalid ${field}: expected an ISO 8601 date-time such as "2026-08-10T09:00:00Z" ` +
    'or "2026-08-10T09:00:00+02:00".';
  if (!ISO_DATETIME_PATTERN.test(trimmed)) {
    throw new Error(guidance);
  }
  // Make the zone-less-is-UTC convention explicit before parsing so the
  // result does not depend on the host's local timezone.
  const hasExplicitZone = /(Z|[+-]\d{2}:\d{2})$/.test(trimmed);
  const parsed = new Date(hasExplicitZone ? trimmed : `${trimmed}Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(guidance);
  }
  // Graph's dateTimeTimeZone pairs a zone-less wall-clock string with the
  // timeZone field we send ("UTC"), so convert to UTC and strip the
  // milliseconds and trailing "Z" — passing an offset or "Z" through
  // verbatim would mislabel the instant.
  return parsed.toISOString().slice(0, 'YYYY-MM-DDTHH:mm:ss'.length);
}

/**
 * Validate and normalize a scheduled out-of-office window: both bounds must
 * be ISO 8601 date-times (offsets converted to UTC) and start must precede
 * end. Throws with actionable guidance otherwise. Idempotent — its own
 * output re-normalizes to itself.
 */
export function normalizeScheduledWindow(
  scheduledStart: string | undefined,
  scheduledEnd: string | undefined,
): { start: string; end: string } {
  const start = normalizeScheduledDateTime(scheduledStart ?? '', 'scheduledStart');
  const end = normalizeScheduledDateTime(scheduledEnd ?? '', 'scheduledEnd');
  if (start >= end) {
    throw new Error('Invalid schedule: scheduledStart must be earlier than scheduledEnd.');
  }
  return { start, end };
}

export async function setAutomaticReplies(
  client: Client,
  args: SetAutomaticRepliesArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const setting: Record<string, unknown> = { status: args.status };
  if (args.internalReplyMessage !== undefined) {
    setting.internalReplyMessage = args.internalReplyMessage;
  }
  if (args.externalReplyMessage !== undefined) {
    setting.externalReplyMessage = args.externalReplyMessage;
  }
  if (args.externalAudience !== undefined) {
    setting.externalAudience = args.externalAudience;
  }
  if (args.status === 'scheduled') {
    const { start, end } = normalizeScheduledWindow(args.scheduledStart, args.scheduledEnd);
    setting.scheduledStartDateTime = { dateTime: start, timeZone: 'UTC' };
    setting.scheduledEndDateTime = { dateTime: end, timeZone: 'UTC' };
  }

  const response = await client
    .api('/me/mailboxSettings')
    .options({ signal })
    .patch({ automaticRepliesSetting: setting });
  const updated = z
    .object({ automaticRepliesSetting: AutomaticRepliesSettingSchema })
    .passthrough()
    .parse(response);

  return {
    success: true,
    status: updated.automaticRepliesSetting.status ?? args.status,
    message:
      args.status === 'disabled'
        ? 'Automatic replies turned off'
        : 'Automatic replies updated',
  };
}
