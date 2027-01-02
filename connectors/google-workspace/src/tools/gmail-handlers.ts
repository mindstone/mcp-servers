import { createHash } from 'node:crypto';
import { buildComposeSend } from '../resources/compose-email-template.js';
import { centralReadPath, type FileReadContext } from '../file-read-context.js';
import { getGmailService } from '../modules/gmail/index.js';
import { getAccountManager, validateEmail, resolveEmail } from '../modules/accounts/index.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AttachmentRefusedError, extractHttpStatus, isPassthroughGoogleError, toMcpError } from '../utils/apiError.js';
import { MAX_ATTACHMENT_BYTES, SendEmailParams } from '../modules/gmail/types.js';
import {
  ManageLabelParams,
  ManageLabelAssignmentParams,
  ManageLabelFilterParams
} from '../modules/gmail/services/label.js';
import { AttachmentService } from '../modules/attachments/service.js';
import { ATTACHMENT_FOLDERS } from '../modules/attachments/types.js';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'fs';
import path from 'path';
import { McpToolResponse } from './types.js';
import { assertSendEmailArgs, attachments as attachmentsInput } from './gmail-input.js';
import { validateInput } from './input-schemas.js';
import { unwrapUntrusted, wrapUntrustedJsonValues } from '../utils/untrusted-content.js';
import { wrapUntrustedContent, wrapUntrustedJsonControls } from '../utils/untrusted-controls.js';
import logger from '../utils/logger.js';

// Singleton instances
let gmailService: ReturnType<typeof getGmailService>;
let accountManager: ReturnType<typeof getAccountManager>;
let attachmentService: AttachmentService;

/**
 * Initialize required services
 */
async function initializeServices() {
  if (!gmailService) {
    gmailService = getGmailService();
    await gmailService.initialize();
  }

  if (!accountManager) {
    accountManager = getAccountManager();
  }

  if (!attachmentService) {
    attachmentService = AttachmentService.getInstance();
  }
}

import { 
  GmailAttachment, 
  OutgoingGmailAttachment,
  IncomingGmailAttachment
} from '../modules/gmail/types.js';
import { ManageAttachmentParams } from './types.js';

interface ReplyThreadingHeaders {
  threadId?: string;
  inReplyTo?: string;
  references?: string[];
}

interface ReplyThreadingResolution {
  headers: ReplyThreadingHeaders;
  /**
   * Set when the original message could not be fetched — the reply still
   * goes out, but unthreaded. Surfaced both as a structured warn (visible to
   * the host/logs) and in the tool result, so the degraded outcome is
   * observable rather than a console.warn that vanishes. The reply working
   * is deliberate: a threading lookup failure should not block the send.
   */
  degradedReason?: string;
}

const NO_REPLY_THREADING: ReplyThreadingResolution = { headers: {} };

const REPLY_THREADING_WARNING_CODE = 'reply_threading_degraded';

const gmailId = z.string().regex(/^\S+$/);
const expectedReplyArgs = z.object({
  expected_thread_id: gmailId,
  reply_to_message_id: gmailId,
});
const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM = `${ATEXT}(?:\\.${ATEXT})*`;
const messageIdHeaderValue = z.string().regex(new RegExp(`^<${DOT_ATOM}@${DOT_ATOM}>$`));
const replyHeaders = z.object({
  inReplyTo: messageIdHeaderValue,
  references: z.array(messageIdHeaderValue).nonempty(),
});

/**
 * A verified reply checks the headers it sends (In-Reply-To and the References kept, at most 50),
 * by validation alone, as tool arguments are checked. Headers that fail refuse the send rather than
 * throwing; a parent reference the reply leaves out is not sent, so it is not checked.
 */
function hasVerifiableReplyHeaders(outgoing: ReplyThreadingHeaders): boolean {
  return replyHeaders.validate(outgoing);
}

function sendNotExecuted(code: 'reply_target_unverified' | 'attachment_unverified', message: string, nextStep?: string) {
  const payload = {
    error: message,
    ok: false,
    code,
    resolution: nextStep ? `${message} ${nextStep}` : message,
    status: 'not_executed',
    message,
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function validateExpectedReplyArguments(args: Record<string, unknown>) {
  if (args.expected_thread_id !== undefined && !expectedReplyArgs.safeParse(args).success) {
    return sendNotExecuted('reply_target_unverified', 'Email was not sent. Use a valid expected_thread_id and reply_to_message_id.');
  }
}

function unthreadedReplyReason(replyToMessageId: string): string {
  return (
    `Could not fetch the original message ${replyToMessageId}, so the reply is NOT ` +
    'threaded onto it — it will go out as a new, separate conversation.'
  );
}

/**
 * Attach the degraded-threading warning to a tool result (additive `warnings`
 * array) so the agent — and through it the user — can see that a reply went
 * out unthreaded. Connector-authored text only: no external content is
 * embedded, so no untrusted-content envelope is needed.
 */
function withReplyThreadingWarning<T>(result: T, degradedReason?: string): T {
  if (degradedReason === undefined) return result;
  if (result === null || typeof result !== 'object') return result;
  return {
    ...(result as Record<string, unknown>),
    warnings: [{ code: REPLY_THREADING_WARNING_CODE, message: degradedReason }],
  } as T;
}

async function resolveReplyThreading(
  email: string,
  replyToMessageId: string,
  expectedReply?: { threadId: string; subject: string },
): Promise<ReplyThreadingResolution> {
  try {
    const originalMessage = expectedReply
      ? await gmailService.getMessage(email, replyToMessageId, ['Subject'])
      : await gmailService.getMessage(email, replyToMessageId);
    if (!originalMessage) {
      if (expectedReply) return NO_REPLY_THREADING;
      logger.warn(
        '[gmail-handlers] Reply threading degraded: original message not found; sending unthreaded',
      );
      return { headers: {}, degradedReason: unthreadedReplyReason(replyToMessageId) };
    }

    const result: ReplyThreadingHeaders = { threadId: originalMessage.threadId };

    const messageIdHeader = originalMessage.headers?.find(
      (h: { name: string; value: string }) => h.name.toLowerCase() === 'message-id'
    );
    if (messageIdHeader) {
      result.inReplyTo = messageIdHeader.value;
    }

    const referencesHeader = originalMessage.headers?.find(
      (h: { name: string; value: string }) => h.name.toLowerCase() === 'references'
    );
    const existingRefs = referencesHeader?.value?.split(/\s+/).filter(Boolean) || [];
    if (result.inReplyTo) {
      const allRefs = [...existingRefs, result.inReplyTo];
      // Keep the first and last refs to preserve thread origin and immediate parent
      const MAX_REFS = 50;
      result.references = allRefs.length > MAX_REFS
        ? [allRefs[0], ...allRefs.slice(-(MAX_REFS - 1))]
        : allRefs;
    } else if (existingRefs.length > 0) {
      result.references = existingRefs;
    }

    if (expectedReply) {
      const parentSubject = originalMessage.headers?.find(h => h.name.toLowerCase() === 'subject')?.value;
      const replyPrefix = /^(?:re:[ \t]*)+/i;
      if (
        originalMessage.id !== replyToMessageId ||
        originalMessage.threadId !== expectedReply.threadId ||
        !parentSubject ||
        /[\r\n]/.test(expectedReply.subject) ||
        parentSubject.replace(replyPrefix, '') !== expectedReply.subject.replace(replyPrefix, '') ||
        !hasVerifiableReplyHeaders(result)
      ) {
        return NO_REPLY_THREADING;
      }
    }

    return { headers: result };
  } catch (error) {
    if (isPassthroughGoogleError(error)) throw error;
    if (expectedReply) return NO_REPLY_THREADING;
    logger.warn(
      `[gmail-handlers] Reply threading degraded: failed to fetch original message (status ${extractHttpStatus(error) ?? 'unknown'})`,
    );
    return { headers: {}, degradedReason: unthreadedReplyReason(replyToMessageId) };
  }
}

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
};

function isPathInsideDirectory(candidatePath: string, rootPath: string): boolean {
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${path.sep}`);
}

function getAttachmentWorkspaceRoot(): string {
  const workspaceBase = process.env.MCP_WORKSPACE_PATH || process.env.WORKSPACE_BASE_PATH;
  if (!workspaceBase) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Attachment paths require MCP_WORKSPACE_PATH to be set to the workspace root.'
    );
  }

  const rootPath = path.resolve(workspaceBase);
  const rootStats = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!rootStats || rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'MCP_WORKSPACE_PATH must point to a real workspace directory, not a symlink or file.'
    );
  }

  return realpathSync.native(rootPath);
}

const verifiedAttachmentSchema = z.object({
  path: z.string().min(1),
  // Line breaks are stripped from MIME headers and backslashes escape quoted filename characters.
  name: z.string().min(1).regex(/^[^\\\r\n]+$/),
  expected_sha256: z.string().length(64).regex(/^[0-9a-fA-F]+$/),
  content: z.undefined().optional(),
});
type VerifiedAttachment = z.infer<typeof verifiedAttachmentSchema>;
class AttachmentVerificationError extends Error {}

function assertAttachmentFits(bytes: number): void {
  if (bytes <= MAX_ATTACHMENT_BYTES) return;
  // Rounded up, so a file just over the limit never reads as exactly the limit.
  const megabytes = Math.ceil(bytes / (1024 * 1024) * 10) / 10;
  throw new AttachmentRefusedError(
    `the attachment is ${megabytes} MB, over Gmail’s ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit`,
    `Attachment size ${bytes} exceeds maximum allowed size ${MAX_ATTACHMENT_BYTES}. Attach a smaller file, or share a link to it instead.`
  );
}

function isMissingFile(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** @internal Exported for tests. */
export function resolveAttachmentFromPath(
  filePath: string, context?: FileReadContext, location: (string | number)[] = [], expected?: VerifiedAttachment, ordinary = false,
): { content: string; name: string; mimeType: string; size: number } {
  const refuse = (reason: string, advice: string) =>
    ordinary ? new AttachmentRefusedError(reason, advice) : new McpError(ErrorCode.InvalidParams, advice);
  let candidateRealpath = centralReadPath(context, filePath, location);
  if (candidateRealpath === undefined) {
    const rootRealpath = getAttachmentWorkspaceRoot();
    const candidatePath = path.resolve(filePath);
    const candidateStats = lstatSync(candidatePath);
    if (candidateStats.isSymbolicLink()) {
      throw refuse('the attachment is a link to another file',
        'Attachment path must not be a symbolic link.');
    }

    candidateRealpath = realpathSync.native(candidatePath);
    if (!isPathInsideDirectory(candidateRealpath, rootRealpath)) {
      throw refuse('the attachment is outside the folder files can be attached from',
        `Attachment path must be within the workspace directory. Got: ${filePath}`);
    }

  }

  if (context?.mode === 'central' && realpathSync(candidateRealpath) !== candidateRealpath) {
    throw refuse('the attachment changed while it was being checked',
      'Attachment file changed while it was being verified; refusing to read it.');
  }

  // Pin the identity (device + inode) of the object that passed containment.
  // O_NOFOLLOW only refuses a symlink in the FINAL path component — an
  // attacker who swaps an intermediate directory for an out-of-workspace
  // symlink between this check and the open would otherwise redirect the read.
  // Re-verifying the opened descriptor's identity against the validated one
  // fails closed on any such swap (ancestor-directory or final-component).
  const validatedStats = statSync(candidateRealpath);
  if (!validatedStats.isFile()) {
    throw refuse('the attachment isn’t a file',
      'Attachment path must point to a regular file.');
  }

  // Open once and read through the fd: checking the path and then re-opening it
  // by name would leave a swap race between the containment check and the read.
  // O_NOFOLLOW (where the platform supports it) refuses a symlink planted in
  // that window.
  const fd = openSync(candidateRealpath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw refuse('the attachment isn’t a file',
        'Attachment path must point to a regular file.');
    }
    if (stats.dev !== validatedStats.dev || stats.ino !== validatedStats.ino) {
      throw refuse('the attachment changed while it was being checked',
        'Attachment file changed while it was being verified; refusing to read it.');
    }
    if (ordinary) assertAttachmentFits(stats.size);
    const name = path.basename(candidateRealpath);
    if (expected && expected.name !== name) {
      throw new AttachmentVerificationError('Email was not sent. The attachment filename does not match the file.');
    }
    const content = readFileSync(fd);
    if (expected && createHash('sha256').update(content).digest('hex') !== expected.expected_sha256.toLowerCase()) {
      throw new AttachmentVerificationError('Email was not sent. The attachment contents do not match the approved file.');
    }
    const ext = path.extname(candidateRealpath).toLowerCase();
    return {
      content: content.toString('base64'),
      name,
      mimeType: MIME_TYPES[ext] || 'application/octet-stream',
      size: stats.size,
    };
  } finally {
    closeSync(fd);
  }
}

type OutgoingAttachmentInput = Omit<OutgoingGmailAttachment, 'contentId'> & { content_id?: string };

/**
 * `ordinary` attachments are the named `attachments` argument of a create, an update or a send nobody
 * approved. They are checked before any Gmail request, so their refusals can say nothing changed.
 */
function processOutgoingAttachments(
  attachments?: OutgoingAttachmentInput[], context?: FileReadContext, prefix: (string | number)[] = ['attachments'],
  verifiedAttachments?: ReadonlyMap<number, VerifiedAttachment>, ordinary = false,
): OutgoingGmailAttachment[] | undefined {
  if (attachments !== undefined) {
    validateInput(attachmentsInput, 'Provide attachments with a path or base64 content and name. Use a string for content_id.', attachments);
  }
  return attachments?.map((attachment, index) => {
    const inline = attachment.content_id === undefined ? {} : { contentId: attachment.content_id };
    if (attachment.path && !attachment.content) {
      const expected = verifiedAttachments?.get(index);
      let resolved;
      try {
        resolved = resolveAttachmentFromPath(attachment.path, context, [...prefix, index, 'path'], expected, ordinary);
      } catch (error) {
        if (ordinary && isMissingFile(error)) {
          throw new AttachmentRefusedError('it couldn’t find the file to attach',
            'Attachment file was not found. Check the path and try again.');
        }
        if (!expected || error instanceof AttachmentVerificationError) throw error;
        throw new AttachmentVerificationError('Email was not sent. The approved attachment could not be read.', { cause: error });
      }
      return {
        id: attachment.id || resolved.name,
        name: attachment.name || resolved.name,
        mimeType: attachment.mimeType || resolved.mimeType,
        size: (!ordinary && attachment.size) || resolved.size,
        content: resolved.content,
        ...inline,
      } as OutgoingGmailAttachment;
    }
    if (!attachment.content) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Attachment requires either "content" (base64) or "path" (local file): ${attachment.name || 'unnamed'}`
      );
    }
    if (!attachment.name) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Attachment with "content" (base64) also requires "name" (filename).'
      );
    }
    const contentBytes = Buffer.from(attachment.content, 'base64');
    if (ordinary) assertAttachmentFits(contentBytes.length);
    return {
      id: attachment.id || attachment.name,
      name: attachment.name,
      mimeType: attachment.mimeType || 'application/octet-stream',
      size: (!ordinary && attachment.size) || contentBytes.length,
      content: attachment.content,
      ...inline,
    } as OutgoingGmailAttachment;
  });
}

/** Runs before sign-in renewal, whose rerun of the operation could otherwise refuse a file after Gmail was reached. */
function prepareOrdinaryAttachments(
  attachments: OutgoingAttachmentInput[] | undefined, context: FileReadContext | undefined, failure: string,
): OutgoingGmailAttachment[] | undefined {
  try {
    return processOutgoingAttachments(attachments, context, ['attachments'], undefined, true);
  } catch (error) {
    throw toMcpError(error, failure);
  }
}

function readAliasedString(args: Record<string, unknown>, canonicalKey: string, legacyKey: string): string | undefined {
  const value = args[canonicalKey] ?? args[legacyKey];
  return typeof value === 'string' ? value : undefined;
}

function readAliasedNumber(args: Record<string, unknown>, canonicalKey: string, legacyKey: string): number | undefined {
  const value = args[canonicalKey] ?? args[legacyKey];
  return typeof value === 'number' ? value : undefined;
}

function readAliasedBoolean(args: Record<string, unknown>, canonicalKey: string, legacyKey: string): boolean | undefined {
  const value = args[canonicalKey] ?? args[legacyKey];
  if (value === undefined || value === null) return undefined;
  // Fail closed on wrong-typed input (e.g. the string "true") rather than
  // silently treating it as absent — for write flags like clear_end_time a
  // coerced default can mask what the caller asked for.
  if (typeof value !== 'boolean') {
    throw new McpError(
      ErrorCode.InvalidParams,
      `"${canonicalKey}" must be a boolean (true/false), got ${typeof value}`
    );
  }
  return value;
}

function readAliasedStringArray(args: Record<string, unknown>, canonicalKey: string, legacyKey: string): string[] | undefined {
  const value = args[canonicalKey] ?? args[legacyKey];
  return Array.isArray(value) && value.every(item => typeof item === 'string')
    ? value
    : undefined;
}

interface SearchEmailsParams {
  email?: string;
  watch_received?: boolean;

  // Flat parameters (snake_case per MCP convention)
  query?: string;
  max_results?: number;
  from?: string | string[];
  to?: string | string[];
  subject?: string;
  after?: string;
  before?: string;
  hasAttachment?: boolean;
  isUnread?: boolean;
  labels?: string[];
  pageToken?: string;
  includeBody?: boolean;
  returnJson?: boolean;

  // Legacy nested parameters (backwards compatible)
  search?: {
    from?: string | string[];
    to?: string | string[];
    subject?: string;
    content?: string;
    after?: string;
    before?: string;
    hasAttachment?: boolean;
    labels?: string[];
    excludeLabels?: string[];
    includeSpam?: boolean;
    isUnread?: boolean;
  };
  options?: {
    maxResults?: number;
    pageToken?: string;
    format?: 'full' | 'metadata' | 'minimal';
    includeBody?: boolean;
    includeHeaders?: boolean;
    threadedView?: boolean;
    sortOrder?: 'asc' | 'desc';
  };
  messageIds?: string[];
}

const gmailReceivedAtShape = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** @internal Exported for testing only. */
export function formatEmailsAsText(result: { emails: Array<{ id: string; threadId: string; from: string; to: string; subject: string; date: string; receivedAt?: string; snippet?: string; body?: string; labelIds?: string[]; hasAttachment?: boolean; attachments?: Array<{ name: string }> }>, nextPageToken?: string, resultSummary: { total: number; returned: number; hasMore: boolean } }): string {
  const { emails, resultSummary } = result;

  if (emails.length === 0) {
    if (result.nextPageToken) {
      return wrapUntrustedContent(`No emails on this page, but more results may follow. Use page_token: "${result.nextPageToken}" to continue.`, 'google-workspace:gmail:search');
    }
    return 'No emails found matching your search criteria.';
  }

  const lines: string[] = [];
  lines.push(`Found ${resultSummary.returned} email${resultSummary.returned !== 1 ? 's' : ''}${resultSummary.hasMore ? ` (more available)` : ''}:\n`);

  emails.forEach((email, i) => {
    const isUnread = email.labelIds?.includes('UNREAD');
    const labels = email.labelIds?.filter(l => l !== 'UNREAD' && l !== 'INBOX').join(', ') || '';
    const attachmentNote = email.hasAttachment ? ' [has attachments]' : '';

    lines.push(`${i + 1}. **${email.subject || '(no subject)'}**${isUnread ? ' [UNREAD]' : ''}${attachmentNote}`);
    lines.push(`   From: ${email.from}`);
    lines.push(`   Date: ${email.date}`);
    if (email.receivedAt !== undefined) lines.push(`   Received at: ${email.receivedAt}`);
    if (email.snippet) {
      lines.push(`   Preview: "${email.snippet.substring(0, 150)}${email.snippet.length > 150 ? '...' : ''}"`);
    }
    if (email.attachments && email.attachments.length > 0) {
      const attachmentList = email.attachments.map(a => a.name).join(', ');
      lines.push(`   Attachments: ${attachmentList}`);
    }
    lines.push(`   [id: ${email.id}, thread_id: ${email.threadId}${labels ? `, labels: ${labels}` : ''}]`);
    lines.push('');
  });

  if (result.nextPageToken) {
    lines.push(`More results available. Use page_token: "${result.nextPageToken}" to continue.`);
  }

  return wrapUntrustedContent(lines.join('\n'), 'google-workspace:gmail:search');
}

interface ComposeWorkspaceEmailParams {
  email?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
}

interface ComposeWorkspaceEmailResult {
  text: string;
  _meta: {
    ui: {
      resourceUri: string;
      presentation: 'primary';
      viewSummary: string;
      viewRoleLabel: string;
      send: ReturnType<typeof buildComposeSend>;
      structuredFallback: {
        kind: 'email-draft';
        payload: {
          to: string[];
          cc: string[];
          bcc: string[];
          subject: string;
          body: string;
        };
      };
    };
  };
  structuredContent: {
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    body: string;
    email: string;
    sendEmail: string | null;
  };
}

const ANSI_ESCAPE_SEQUENCE_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const HTML_TAG_PATTERN = /<[^>]*>/g;

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sanitizeViewSummaryPart(value: string): string {
  return value
    .replace(ANSI_ESCAPE_SEQUENCE_PATTERN, '')
    .replace(HTML_TAG_PATTERN, '')
    .trim();
}

interface ManageDraftParams {
  email?: string;
  action: 'create' | 'read' | 'update' | 'delete' | 'send';
  draft_id?: string;
  draftId?: string;
  data?: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
    is_html?: boolean;
    isHtml?: boolean;
    attachments?: OutgoingAttachmentInput[];
    reply_to_message_id?: string;
    replyToMessageId?: string;
    thread_id?: string;
    threadId?: string;
    in_reply_to?: string;
    inReplyTo?: string;
    references?: string[];
  };
}

function normalizeDraftData(data: ManageDraftParams['data']) {
  if (!data) {
    return undefined;
  }

  return {
    to: data.to,
    subject: data.subject,
    body: data.body,
    cc: data.cc,
    bcc: data.bcc,
    isHtml: data.is_html ?? data.isHtml,
    attachments: data.attachments,
    replyToMessageId: data.reply_to_message_id ?? data.replyToMessageId,
    threadId: data.thread_id ?? data.threadId,
    inReplyTo: data.in_reply_to ?? data.inReplyTo,
    references: data.references,
  };
}

// Fail loudly on a malformed recipient list — a non-array crashes buildMimeMessage
// deep in the service and used to surface as an opaque InternalError. Empty arrays are
// valid for drafts, so only the shape is checked here. Covers to/cc/bcc alike.
function assertRecipientsArray(value: unknown, field: 'to' | 'cc' | 'bcc'): void {
  if (value !== undefined && !Array.isArray(value)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Draft recipients (${field}) must be an array of email addresses`
    );
  }
}

export async function handleComposeWorkspaceEmail(
  params: ComposeWorkspaceEmailParams
): Promise<ComposeWorkspaceEmailResult> {
  const to = Array.isArray(params.to)
    ? params.to.filter((addr) => typeof addr === 'string' && addr.trim().length > 0)
    : [];
  const cc = Array.isArray(params.cc) ? params.cc : [];
  const bcc = Array.isArray(params.bcc) ? params.bcc : [];
  const subject = typeof params.subject === 'string' ? params.subject : '';
  const body = typeof params.body === 'string' ? params.body : '';

  if (to.length === 0 || subject.trim().length === 0 || body.trim().length === 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'compose_workspace_email requires non-empty "to" (at least one recipient), "subject", and "body". Provide all three so the editable draft has content for the user to review.'
    );
  }

  await initializeServices();
  const email = await resolveEmail(params);

  const recipientSummary = to.length > 0 ? to.join(', ') : '(no recipients)';
  const fallbackSubject = truncateText(subject, 256);
  const fallbackBody = truncateText(body, 5_000);
  const viewSummaryRecipient = truncateText(sanitizeViewSummaryPart(recipientSummary), 120);
  const viewSummarySubject = truncateText(sanitizeViewSummaryPart(subject), 120);
  const viewSummary = truncateText(
    `Email draft to ${viewSummaryRecipient || '(no recipients)'} — subject "${viewSummarySubject}".`,
    280,
  );

  const draftData = { to, cc, bcc, subject, body, email, sendEmail: params.email ?? null };

  return {
    text: `Drafting email to ${recipientSummary} with subject "${subject}"\n\n${JSON.stringify(draftData)}\n\n[View: ui://google-workspace/compose-email]`,
    _meta: {
      ui: {
        resourceUri: 'ui://google-workspace/compose-email',
        presentation: 'primary',
        viewSummary,
        viewRoleLabel: 'Editable email draft',
        send: buildComposeSend(draftData),
        structuredFallback: {
          kind: 'email-draft',
          payload: { to, cc, bcc, subject: fallbackSubject, body: fallbackBody }
        }
      }
    },
    structuredContent: draftData
  };
}

const receivedWatchArgumentKeys = z.array(z.enum(['email', 'watch_received', 'return_json', 'max_results']));

function unwrapGmailTextList(values: string[] | undefined): string[] | undefined {
  return Array.isArray(values)
    ? values.map(value => typeof value === 'string' ? unwrapUntrusted(value) : value)
    : values;
}

export async function handleSearchWorkspaceEmails(params: SearchEmailsParams & Record<string, unknown>) {
  if (params.watch_received === true && !receivedWatchArgumentKeys.safeParse(Object.keys(params)).success) {
    throw new McpError(ErrorCode.InvalidParams, 'watch_received accepts only email, watch_received, return_json, and max_results.');
  }

  await initializeServices();

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);
  if (params.watch_received === true) {
    const maxResults = params.max_results ?? 25;
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100) {
      throw new McpError(ErrorCode.InvalidParams, 'max_results must be an integer from 1 to 100 for a received-mail check.');
    }
    return accountManager.withTokenRenewal(email, async () => {
      try {
        const page = await gmailService.getReceivedWatchPage(email, maxResults);
        return wrapUntrustedJsonControls(page, 'google-workspace:gmail:search', [
          'nextPageToken', 'emails.*.id', 'emails.*.threadId',
        ]);
      } catch (error) {
        throw toMcpError(error, 'Failed to check received emails');
      }
    });
  }
  const rawParams = params as unknown as Record<string, unknown>;
  const hasAttachment = readAliasedBoolean(rawParams, 'has_attachment', 'hasAttachment');
  const isUnread = readAliasedBoolean(rawParams, 'is_unread', 'isUnread');
  const pageToken = readAliasedString(rawParams, 'page_token', 'pageToken')
    ?? readAliasedString({ ...params.options }, 'page_token', 'pageToken');
  const includeBody = readAliasedBoolean(rawParams, 'include_body', 'includeBody');
  const messageIds = readAliasedStringArray(rawParams, 'message_ids', 'messageIds');

  // Merge flat parameters with legacy nested parameters (flat takes precedence)
  // This provides backwards compatibility while supporting the new flat schema
  const mergedSearch: SearchEmailsParams['search'] = {
    // Start with legacy nested search params
    ...params.search,
    // Flat params override nested (preferred API)
    ...(params.from !== undefined && { from: params.from }),
    ...(params.to !== undefined && { to: params.to }),
    ...(params.subject !== undefined && { subject: params.subject }),
    ...(params.after !== undefined && { after: params.after }),
    ...(params.before !== undefined && { before: params.before }),
    ...(hasAttachment !== undefined && { hasAttachment }),
    ...(isUnread !== undefined && { isUnread }),
    ...(params.labels !== undefined && { labels: params.labels }),
  };

  // Handle query param: maps to search.content, AND-ed with other filters
  // Also accept 'q' as alias for 'query' (common LLM pattern)
  const queryParam = params.query || (params as unknown as Record<string, unknown>).q as string | undefined;
  if (queryParam) {
    if (mergedSearch.content) {
      // AND the query with existing content
      mergedSearch.content = `(${mergedSearch.content}) (${queryParam})`;
    } else {
      mergedSearch.content = queryParam;
    }
  }

  // Merge options (snake_case canonical, flat params take precedence)
  const mergedOptions: SearchEmailsParams['options'] = {
    ...params.options,
    ...(params.max_results !== undefined && { maxResults: params.max_results }),
    ...(pageToken !== undefined && { pageToken }),
    ...(includeBody !== undefined && { includeBody }),
  };

  // Also accept backwards-compatible aliases: maxResults (camelCase), limit
  const unknownParams = params as unknown as Record<string, unknown>;
  if ('maxResults' in unknownParams && mergedOptions.maxResults === undefined) {
    mergedOptions.maxResults = unknownParams.maxResults as number;
  }
  if ('limit' in unknownParams && mergedOptions.maxResults === undefined) {
    mergedOptions.maxResults = unknownParams.limit as number;
  }
  if (typeof unknownParams.max_messages === 'number' && mergedOptions.maxResults === undefined) {
    mergedOptions.maxResults = unknownParams.max_messages;
  }

  const search = {
    ...mergedSearch,
    labels: unwrapGmailTextList(mergedSearch.labels),
    excludeLabels: unwrapGmailTextList(mergedSearch.excludeLabels),
  };
  const options = mergedOptions;

  // Normalize search.from - if it's a partial name (no @), convert to content query
  // This helps when LLMs pass names like "Solena" instead of full email addresses
  let normalizedSearch = { ...search };
  if (search.from && !search.content) {
    const fromValues = Array.isArray(search.from) ? search.from : [search.from];
    const hasPartialName = fromValues.some(f => !f.includes('@'));
    if (hasPartialName) {
      // Convert partial names to content query for better matching
      // Gmail's from: operator works with partial matches, but content search is more flexible
      const fromQuery = fromValues.map(f => `from:${f}`).join(' OR ');
      normalizedSearch = {
        ...search,
        from: undefined,
        content: search.content ? `(${search.content}) AND (${fromQuery})` : fromQuery
      };
    }
  }

  const returnJson = readAliasedBoolean(rawParams, 'return_json', 'returnJson') ?? false;

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const result = await gmailService.getEmails({ email, search: normalizedSearch, options, messageIds });

      // Return formatted text by default, JSON only when explicitly requested
      if (returnJson) {
        return wrapUntrustedJsonControls(result, 'google-workspace:gmail:search', [
          'nextPageToken', 'emails.*.id', 'emails.*.threadId', 'emails.*.attachments.*.id',
          'threads.{}.messages.*',
          { path: 'emails.*.receivedAt', shape: gmailReceivedAtShape },
        ]);
      }
      return formatEmailsAsText(result);
    } catch (error) {
      throw toMcpError(error, 'Failed to search emails');
    }
  });
}

interface GetThreadParams {
  email?: string;
  thread_id?: string;
  threadId?: string;
  message_id?: string;
  messageId?: string;
  id?: string;
  max_messages?: number;
  maxMessages?: number;
  offset?: number;
  include_body?: boolean;
  includeBody?: boolean;
  include_full_bodies?: boolean;
  includeFullBodies?: boolean;
  return_json?: boolean;
  returnJson?: boolean;
}

// Format thread as human-readable text
const DEFAULT_FULL_BODY_TAIL = 2;

export function formatThreadAsText(result: { threadId: string; messagesCount: number; hasMore?: boolean; nextOffset?: number; messages: Array<{ id: string; from: string; to: string[]; date: string; receivedAt?: string; subject: string; snippet?: string; body?: { text?: string; html?: string }; attachments?: Array<{ id: string; filename: string; mimeType: string; size: number }> }> }, offset = 0, includeFullBodies = false): string {
  const { threadId, messagesCount, hasMore, nextOffset, messages } = result;

  if (messages.length === 0) {
    if (offset > 0) {
      return wrapUntrustedContent(`Thread ${threadId} has no more messages beyond offset ${offset} (${messagesCount} total).`, `google-workspace:gmail:thread/${threadId}`);
    }
    return wrapUntrustedContent(`Thread ${threadId} is empty.`, `google-workspace:gmail:thread/${threadId}`);
  }

  // Get subject from first message
  const subject = messages[0]?.subject || '(no subject)';

  const lines: string[] = [];
  lines.push(`**Thread: ${subject}**`);
  lines.push(`[threadId: ${threadId}, ${messagesCount} message${messagesCount !== 1 ? 's' : ''}]\n`);

  const fullBodyThreshold = includeFullBodies ? -Infinity : messages.length - DEFAULT_FULL_BODY_TAIL;
  let abbreviatedCount = 0;

  messages.forEach((msg, i) => {
    lines.push(`--- Message ${offset + i + 1} of ${messagesCount} ---`);
    lines.push(`From: ${msg.from}`);
    lines.push(`To: ${msg.to.join(', ')}`);
    lines.push(`Date: ${msg.date}`);
    if (msg.receivedAt !== undefined) lines.push(`Received at: ${msg.receivedAt}`);
    lines.push(`[id: ${msg.id}]`);

    const showFullBody = i >= fullBodyThreshold;
    if (showFullBody && msg.body?.text) {
      const bodyText = msg.body.text.length > 2000
        ? msg.body.text.substring(0, 2000) + '\n...[truncated]'
        : msg.body.text;
      lines.push(`\n${bodyText}`);
    } else if (msg.snippet) {
      lines.push(`\nPreview: "${msg.snippet}"`);
      if (!showFullBody) abbreviatedCount += 1;
    }
    if (msg.attachments && msg.attachments.length > 0) {
      const attachmentList = msg.attachments.map(a => {
        const sizeStr = a.size >= 1024 * 1024
          ? `${(a.size / (1024 * 1024)).toFixed(1)} MB`
          : a.size >= 1024
            ? `${(a.size / 1024).toFixed(0)} KB`
            : `${a.size} B`;
        return `${a.filename} (${sizeStr})`;
      }).join(', ');
      lines.push(`   📎 Attachments: ${attachmentList}`);
    }
    lines.push('');
  });

  if (abbreviatedCount > 0) {
    lines.push(`(${abbreviatedCount} earlier message${abbreviatedCount === 1 ? '' : 's'} abbreviated to preview only. Pass include_full_bodies: true to fetch full content.)`);
  }

  if (hasMore && nextOffset !== undefined) {
    lines.push(`More messages available. Use offset: ${nextOffset} to continue.`);
  }

  return wrapUntrustedContent(lines.join('\n'), `google-workspace:gmail:thread/${threadId}`);
}

export async function handleGetWorkspaceEmailThread(params: GetThreadParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;
  const requestedThreadId = readAliasedString(rawParams, 'thread_id', 'threadId');
  const maxMessages = readAliasedNumber(rawParams, 'max_messages', 'maxMessages') ?? 50;
  const offset = typeof params.offset === 'number' ? params.offset : 0;
  const includeBody = readAliasedBoolean(rawParams, 'include_body', 'includeBody') ?? true;
  const includeFullBodies = readAliasedBoolean(rawParams, 'include_full_bodies', 'includeFullBodies') ?? false;
  const returnJson = readAliasedBoolean(rawParams, 'return_json', 'returnJson') ?? false;

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);

  const messageId = readAliasedString(rawParams, 'message_id', 'messageId') ?? readAliasedString(rawParams, 'message_id', 'id');

  if (!requestedThreadId && !messageId) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: "thread_id" (the thread_id shown in search results) or "message_id" (any message id in the thread). ' +
      'Example: { "email": "user@example.com", "thread_id": "thread123" }'
    );
  }

  return accountManager.withTokenRenewal(email, async () => {
    try {
      let threadId = requestedThreadId;
      if (!threadId) {
        // A message id was given instead: one extra lookup finds its thread.
        const message = await gmailService.getMessage(email, messageId as string);
        if (!message) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            `Message not found: "${messageId}" does not exist in the ${email} mailbox. ` +
            'Use search_workspace_emails to find the email and pass its thread_id or id.'
          );
        }
        threadId = message.threadId;
      }
      const result = await gmailService.getThread(email, threadId, { maxMessages, offset, includeBody });

      if (returnJson) {
        const controls = ['threadId', 'messages.*.id', 'messages.*.attachments.*.id',
          { path: 'messages.*.receivedAt', shape: gmailReceivedAtShape }];
        // JSON path: when full bodies aren't requested, strip body content from
        // every message except the last 2 so long threads stay token-cheap.
        // Snippet field is preserved so callers can still see what was elided.
        if (includeBody && !includeFullBodies && result.messages.length > DEFAULT_FULL_BODY_TAIL) {
          const tailStart = result.messages.length - DEFAULT_FULL_BODY_TAIL;
          return wrapUntrustedJsonControls({
            ...result,
            bodies_abbreviated: tailStart,
            messages: result.messages.map((m, i) => i < tailStart ? { ...m, body: undefined } : m),
          }, `google-workspace:gmail:thread/${threadId}`, controls);
        }
        return wrapUntrustedJsonControls(result, `google-workspace:gmail:thread/${threadId}`, controls);
      }
      return formatThreadAsText(result, offset, includeFullBodies);
    } catch (error) {
      throw toMcpError(error, 'Failed to get thread');
    }
  });
}

export async function handleSendWorkspaceEmail(params: Record<string, unknown>, context?: FileReadContext) {
  const verifiedAttachments = new Map<number, VerifiedAttachment>();
  if (Array.isArray(params.attachments)) {
    for (const [index, attachment] of params.attachments.entries()) {
      if (!attachment || typeof attachment !== 'object' || !('expected_sha256' in attachment)) continue;
      const parsed = verifiedAttachmentSchema.safeParse(attachment);
      if (!parsed.success) {
        return sendNotExecuted('attachment_unverified',
          'Email was not sent. Attachment verification requires a file path, a filename, and a valid SHA-256 digest, without inline content.');
      }
      verifiedAttachments.set(index, parsed.data);
    }
  }
  assertSendEmailArgs(params);
  await initializeServices();
  const { to, subject, body, cc, bcc } = params;
  const attachments = params.attachments as OutgoingAttachmentInput[] | undefined;
  const rawParams = params as unknown as Record<string, unknown>;
  const isHtml = readAliasedBoolean(rawParams, 'is_html', 'isHtml');
  const replyToMessageId = readAliasedString(rawParams, 'reply_to_message_id', 'replyToMessageId');
  const expectedThreadId = params.expected_thread_id;
  const expectedReply = expectedThreadId === undefined ? undefined : { threadId: expectedThreadId, subject };

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);

  // Catch common parameter mistakes
  const unknownParams = rawParams;

  // Catch 'recipient'/'recipients' instead of 'to'
  if ('recipient' in unknownParams || 'recipients' in unknownParams) {
    const passedRecipient = unknownParams.recipient || unknownParams.recipients;
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid parameter: '${unknownParams.recipient ? 'recipient' : 'recipients'}' is not supported. Use 'to' instead. ` +
      `Example: { "email": "sender@example.com", "to": ${JSON.stringify(Array.isArray(passedRecipient) ? passedRecipient : [passedRecipient])}, "subject": "...", "body": "..." }`
    );
  }

  // Catch 'message'/'content'/'text' instead of 'body'
  if ('message' in unknownParams || 'content' in unknownParams || 'text' in unknownParams) {
    const paramName = 'message' in unknownParams ? 'message' : ('content' in unknownParams ? 'content' : 'text');
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid parameter: '${paramName}' is not supported. Use 'body' instead. ` +
      `Example: { "email": "sender@example.com", "to": ["recipient@example.com"], "subject": "...", "body": "Your message here" }`
    );
  }

  // Catch 'html' instead of 'is_html'
  if ('html' in unknownParams) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid parameter: 'html' is not supported. Use 'is_html' (boolean) instead. ` +
      `Example: { "email": "...", "to": [...], "subject": "...", "body": "<html>...</html>", "is_html": true }`
    );
  }

  // Catch 'from' instead of 'email'
  if ('from' in unknownParams) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid parameter: 'from' is not supported. Use 'email' for the sender address. ` +
      `Example: { "email": "${unknownParams.from}", "to": [...], "subject": "...", "body": "..." }`
    );
  }

  if (!to || !Array.isArray(to) || to.length === 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: "to" (array of recipient email addresses). ' +
      'Example: { "email": "sender@example.com", "to": ["recipient@example.com"], "subject": "Hello", "body": "Message content" }'
    );
  }

  if (!subject) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: "subject" (email subject line). ' +
      'Example: { "email": "sender@example.com", "to": ["recipient@example.com"], "subject": "Meeting Tomorrow", "body": "..." }'
    );
  }

  if (!body) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: "body" (email content). ' +
      'Example: { "email": "...", "to": [...], "subject": "...", "body": "Your message here" }. ' +
      'For HTML emails, set "is_html": true'
    );
  }

  to.forEach(validateEmail);
  if (cc) cc.forEach(validateEmail);
  if (bcc) bcc.forEach(validateEmail);

  // An approved send verifies its files after the reply, as part of what was approved.
  const approved = verifiedAttachments.size > 0 || expectedThreadId !== undefined;
  const ordinaryAttachments = approved ? undefined : prepareOrdinaryAttachments(attachments, context, 'Failed to send email');

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const threadingResolution = replyToMessageId
        ? await resolveReplyThreading(email, replyToMessageId, expectedReply)
        : NO_REPLY_THREADING;

      if (expectedThreadId !== undefined && threadingResolution.headers.threadId !== expectedThreadId) {
        return sendNotExecuted('reply_target_unverified', 'Email was not sent. Gmail could not verify the reply in the requested thread.',
          'Check the intended thread and reply message before sending again.');
      }

      const emailParams: SendEmailParams = {
        email,
        to,
        subject,
        body,
        cc,
        bcc,
        isHtml,
        threadId: threadingResolution.headers.threadId,
        inReplyTo: threadingResolution.headers.inReplyTo,
        references: threadingResolution.headers.references,
        attachments: approved
          ? processOutgoingAttachments(attachments, context, ['attachments'], verifiedAttachments)
          : ordinaryAttachments
      };

      const sendResult = await gmailService.sendEmail(emailParams);
      // Degraded reply threading is observable in the result (additive
      // `warnings`), not just in the logs — the send still succeeds.
      const payload = withReplyThreadingWarning(sendResult, threadingResolution.degradedReason);
      // Return an McpToolResponse-shaped result so the identifiers survive as
      // structuredContent (hoisted by super-mcp) — the compose-email UI reads
      // { messageId, threadId } from it to build an "Open in Gmail" deep link.
      // The text block preserves the same JSON the model saw before this change.
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    } catch (error) {
      if (error instanceof AttachmentVerificationError) return sendNotExecuted('attachment_unverified', error.message,
        'Check that the attachment matches the intended file before sending again.');
      throw toMcpError(error, 'Failed to send email');
    }
  });
}

export async function handleGetWorkspaceGmailSettings(params: { email?: string }) {
  await initializeServices();

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      return await gmailService.getWorkspaceGmailSettings({ email });
    } catch (error) {
      throw toMcpError(error, 'Failed to get Gmail settings');
    }
  });
}

/**
 * Parses a vacation start/end timestamp per the repo's epoch-ms rules: a number
 * or digit-only string in the unambiguous epoch-ms window [1e12, 1e14), or a
 * parseable date string. Anything else — notably Unix *seconds* like
 * 1735689600, which would silently be 1000x off — is rejected.
 */
function parseEpochMsField(value: unknown, fieldName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1e12 || value >= 1e14) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `${fieldName} numbers must be epoch milliseconds (e.g. 1735689600000), not seconds`
      );
    }
    return value;
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) {
      const parsed = Number(value);
      if (parsed >= 1e12 && parsed < 1e14) return parsed;
      throw new McpError(
        ErrorCode.InvalidParams,
        `${fieldName} digit-only strings must be epoch milliseconds (e.g. 1735689600000), not seconds`
      );
    }
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `${fieldName} must be epoch milliseconds or a parseable date string (e.g. "2026-08-07")`
      );
    }
    return parsed;
  }
  throw new McpError(ErrorCode.InvalidParams, `${fieldName} must be a number or a date string`);
}

export interface UpdateVacationResponderToolParams {
  email?: string;
  enabled?: boolean;
  response_subject?: string;
  responseSubject?: string;
  response_body?: string;
  responseBody?: string;
  start_time?: number | string;
  startTime?: number | string;
  end_time?: number | string;
  endTime?: number | string;
  clear_end_time?: boolean;
  clearEndTime?: boolean;
  contacts_only?: boolean;
  contactsOnly?: boolean;
  domain_only?: boolean;
  domainOnly?: boolean;
}

export async function handleUpdateWorkspaceVacationResponder(params: UpdateVacationResponderToolParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;
  const email = await resolveEmail(params);

  const enabled = readAliasedBoolean(rawParams, 'enabled', 'enabled');
  if (enabled === undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: "enabled" (true to turn the out-of-office reply on, false to turn it off)'
    );
  }

  const startTime = parseEpochMsField(rawParams.start_time ?? rawParams.startTime, 'start_time');
  const endTime = parseEpochMsField(rawParams.end_time ?? rawParams.endTime, 'end_time');
  const clearEndTime = readAliasedBoolean(rawParams, 'clear_end_time', 'clearEndTime') ?? false;
  if (clearEndTime && endTime !== undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Pass either end_time or clear_end_time, not both'
    );
  }
  if (startTime !== undefined && endTime !== undefined && endTime <= startTime) {
    throw new McpError(ErrorCode.InvalidParams, 'end_time must be after start_time');
  }

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const result = await gmailService.updateVacationResponder({
        email,
        enabled,
        responseSubject: readAliasedString(rawParams, 'response_subject', 'responseSubject'),
        responseBody: readAliasedString(rawParams, 'response_body', 'responseBody'),
        startTime,
        endTime,
        clearEndTime,
        contactsOnly: readAliasedBoolean(rawParams, 'contacts_only', 'contactsOnly'),
        domainOnly: readAliasedBoolean(rawParams, 'domain_only', 'domainOnly')
      });
      return wrapUntrustedJsonValues(result, 'google-workspace:gmail:vacation-responder');
    } catch (error) {
      throw toMcpError(error, 'Failed to update vacation responder');
    }
  });
}

export async function handleListWorkspaceSendAs(params: { email?: string }) {
  await initializeServices();
  const email = await resolveEmail(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const result = await gmailService.listSendAs({ email });
      return wrapUntrustedJsonValues(result, 'google-workspace:gmail:send-as');
    } catch (error) {
      throw toMcpError(error, 'Failed to list send-as aliases');
    }
  });
}

export async function handleManageWorkspaceDraft(params: ManageDraftParams, context?: FileReadContext, attachmentLocation: (string | number)[] = ['data', 'attachments']) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;
  const action = params.action;
  const draftId = readAliasedString(rawParams, 'draft_id', 'draftId');
  const data = normalizeDraftData(params.data);

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);

  if (!action) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Action is required'
    );
  }

  // The older tool nests its attachments under `data`; those keep their place and their words.
  const nested = attachmentLocation[0] === 'data';
  const ordinaryAttachments = !nested && (action === 'create' || action === 'update')
    ? prepareOrdinaryAttachments(data?.attachments, context, 'Failed to manage draft')
    : undefined;
  const draftAttachments = () =>
    nested ? processOutgoingAttachments(data?.attachments, context, attachmentLocation) : ordinaryAttachments;

  return accountManager.withTokenRenewal(email, async () => {
    try {
      // Resolve reply threading headers if replyToMessageId is provided
      const threadingResolution = data?.replyToMessageId
        ? await resolveReplyThreading(email, data.replyToMessageId)
        : NO_REPLY_THREADING;
      const threading = threadingResolution.headers;

      const managed = await (async () => {
        switch (action) {
          case 'create':
            if (!data) {
              throw new McpError(
                ErrorCode.InvalidParams,
                'Draft data is required for create action'
              );
            }
            assertRecipientsArray(data.to, 'to');
            assertRecipientsArray(data.cc, 'cc');
            assertRecipientsArray(data.bcc, 'bcc');
            if (data.to) data.to.forEach(validateEmail);
            if (data.cc) data.cc.forEach(validateEmail);
            if (data.bcc) data.bcc.forEach(validateEmail);
            {
              // Destructure replyToMessageId out so it doesn't leak to the service
              const { replyToMessageId: _, ...draftData } = data;
              return await gmailService.manageDraft({
                email,
                action: 'create',
                data: {
                  ...draftData,
                  threadId: data.threadId ?? threading.threadId,
                  inReplyTo: data.inReplyTo ?? threading.inReplyTo,
                  references: data.references ?? threading.references,
                  attachments: draftAttachments()
                }
              });
            }

          case 'read':
            return await gmailService.manageDraft({
              email,
              action: 'read',
              draftId,
              pageToken: readAliasedString(rawParams, 'page_token', 'pageToken')
            });

          case 'update':
            if (!draftId || !data) {
              throw new McpError(
                ErrorCode.InvalidParams,
                'Draft ID and data are required for update action'
              );
            }
            assertRecipientsArray(data.to, 'to');
            assertRecipientsArray(data.cc, 'cc');
            assertRecipientsArray(data.bcc, 'bcc');
            if (data.to) data.to.forEach(validateEmail);
            if (data.cc) data.cc.forEach(validateEmail);
            if (data.bcc) data.bcc.forEach(validateEmail);
            {
              const { replyToMessageId: _, ...draftData } = data;
              return await gmailService.manageDraft({
                email,
                action: 'update',
                draftId,
                data: {
                  ...draftData,
                  threadId: data.threadId ?? threading.threadId,
                  inReplyTo: data.inReplyTo ?? threading.inReplyTo,
                  references: data.references ?? threading.references,
                  attachments: draftAttachments()
                }
              });
            }

          case 'delete':
            if (!draftId) {
              throw new McpError(
                ErrorCode.InvalidParams,
                'Draft ID is required for delete action'
              );
            }
            return await gmailService.manageDraft({
              email,
              action: 'delete',
              draftId
            });

          case 'send':
            if (!draftId) {
              throw new McpError(
                ErrorCode.InvalidParams,
                'Draft ID is required for send action'
              );
            }
            return await gmailService.manageDraft({
              email,
              action: 'send',
              draftId
            });

          default:
            throw new McpError(
              ErrorCode.InvalidParams,
              'Invalid action. Supported actions are: create, read, update, delete, send'
            );
        }
      })();

      // A degraded reply-threading lookup still creates/updates the draft
      // (unthreaded) — make that visible in the result, not just the logs.
      return withReplyThreadingWarning(managed, threadingResolution.degradedReason);
    } catch (error) {
      throw toMcpError(error, 'Failed to manage draft');
    }
  });
}

const labelControls = ['id', 'type', 'messageListVisibility', 'labelListVisibility'];
const labelListControls = labelControls.map(field => `labels.*.${field}`);

export async function handleManageWorkspaceLabel(params: ManageLabelParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);
  const labelId = readAliasedString(rawParams, 'label_id', 'labelId');
  const rawData = (rawParams.data ?? {}) as Record<string, unknown>;
  const messageListVisibility = readAliasedString(rawParams, 'message_list_visibility', 'messageListVisibility')
    ?? (typeof rawData.messageListVisibility === 'string' ? rawData.messageListVisibility : undefined);
  const labelListVisibility = readAliasedString(rawParams, 'label_list_visibility', 'labelListVisibility')
    ?? (typeof rawData.labelListVisibility === 'string' ? rawData.labelListVisibility : undefined);
  const color = typeof rawData.color === 'object' && rawData.color !== null
    ? rawData.color as NonNullable<ManageLabelParams['data']>['color']
    : undefined;
  const data = {
    ...(typeof rawData.name === 'string' ? { name: unwrapUntrusted(rawData.name) } : {}),
    ...(messageListVisibility ? { messageListVisibility: messageListVisibility as NonNullable<ManageLabelParams['data']>['messageListVisibility'] } : {}),
    ...(labelListVisibility ? { labelListVisibility: labelListVisibility as NonNullable<ManageLabelParams['data']>['labelListVisibility'] } : {}),
    ...(color ? { color: {
      ...color,
      textColor: typeof color.textColor === 'string' ? unwrapUntrusted(color.textColor) : color.textColor,
      backgroundColor: typeof color.backgroundColor === 'string' ? unwrapUntrusted(color.backgroundColor) : color.backgroundColor,
    } } : {}),
  };

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const result = await gmailService.manageLabel({
        action: params.action,
        email,
        ...(labelId ? { labelId } : {}),
        ...(Object.keys(data).length > 0 ? { data } : {}),
      });
      if (result === undefined) return result;
      return wrapUntrustedJsonControls(result, 'google-workspace:gmail:label',
        'labels' in result ? labelListControls : labelControls);
    } catch (error) {
      throw toMcpError(error, 'Failed to manage label');
    }
  });
}

export async function handleManageWorkspaceLabelAssignment(params: ManageLabelAssignmentParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);
  const messageId = readAliasedString(rawParams, 'message_id', 'messageId');
  const labelIds = readAliasedStringArray(rawParams, 'label_ids', 'labelIds');

  return accountManager.withTokenRenewal(email, async () => {
    try {
      await gmailService.manageLabelAssignment({
        action: params.action,
        email,
        messageId: messageId as string,
        labelIds: labelIds as string[],
      });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: true })
        }]
      };
    } catch (error) {
      throw toMcpError(error, 'Failed to manage label assignment');
    }
  });
}

export async function handleManageWorkspaceAttachment(params: ManageAttachmentParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;
  const { action, source, filename, content } = params;
  const messageId = readAliasedString(rawParams, 'message_id', 'messageId');
  const mimeType = readAliasedString(rawParams, 'mime_type', 'mimeType');

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);

  // Validate all required parameters
  if (!action || !source || !messageId || !filename) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'Invalid attachment management parameters. Required: action, source, message_id, filename'
    );
  }

  return accountManager.withTokenRenewal(email, async () => {
    try {
      // Get shared attachment service instance
      if (!attachmentService) {
        attachmentService = AttachmentService.getInstance();
        await attachmentService.initialize(email);
      }

      // Determine parent folder based on source
      const parentFolder = source === 'email' ? 
        ATTACHMENT_FOLDERS.EMAIL : 
        ATTACHMENT_FOLDERS.CALENDAR;

      switch (action) {
        case 'download': {
          // Check local storage first (handles files uploaded via upload_workspace_attachment)
          const localResult = await attachmentService.findAttachmentByFilename(
            email,
            filename,
            parentFolder
          );

          if (localResult.success) {
            return {
              success: true,
              attachment: localResult.attachment
            };
          }

          if (source === 'calendar') {
            throw new McpError(
              ErrorCode.InvalidRequest,
              'Attachment not found in local storage. Calendar event attachments are Drive files: open them with download_drive_file, passing the attachment\'s fileId as file_id.'
            );
          }

          // Fall back to Gmail API for real Gmail attachments
          const gmailAttachment = await gmailService.getAttachment(email, messageId, filename);

          if (!gmailAttachment || !gmailAttachment.content) {
            throw new McpError(
              ErrorCode.InvalidRequest,
              'Attachment not found or content missing'
            );
          }

          // Process and save the attachment locally
          const result = await attachmentService.processAttachment(
            email,
            {
              content: gmailAttachment.content,
              metadata: {
                name: gmailAttachment.name || `attachment_${Date.now()}`,
                mimeType: gmailAttachment.mimeType || 'application/octet-stream',
                size: gmailAttachment.size || 0
              }
            },
            parentFolder
          );

          if (!result.success) {
            throw new McpError(
              ErrorCode.InternalError,
              `Failed to save attachment: ${result.error}`
            );
          }

          return {
            success: true,
            attachment: result.attachment
          };
        }

        case 'upload': {
          if (!content) {
            throw new McpError(
              ErrorCode.InvalidParams,
              'File content is required for upload'
            );
          }

          // Process attachment using provided filename and mimeType
          const result = await attachmentService.processAttachment(
            email,
            {
              content,
              metadata: {
                name: filename,
                mimeType: mimeType || 'application/octet-stream',
              }
            },
            parentFolder
          );

          if (!result.success) {
            throw new McpError(
              ErrorCode.InternalError,
              `Failed to upload attachment: ${result.error}`
            );
          }

          return {
            success: true,
            attachment: result.attachment
          };
        }

        case 'delete': {
          // Delete attachment by scanning local storage for matching filename
          // The attachment must have been previously downloaded to local storage
          const result = await attachmentService.deleteAttachmentByFilename(
            email,
            filename,
            parentFolder
          );

          if (!result.success) {
            throw new McpError(
              ErrorCode.InvalidRequest,
              result.error || 'Failed to delete attachment'
            );
          }

          return {
            success: true,
            attachment: result.attachment
          };
        }

        default:
          throw new McpError(
            ErrorCode.InvalidParams,
            'Invalid action. Supported actions are: download, upload, delete'
          );
      }
    } catch (error) {
      throw toMcpError(error, 'Failed to manage attachment');
    }
  });
}

const filterControls = ['id', 'labelId', 'criteria.size.operator'];
const filterListControls = filterControls.map(field => `filters.*.${field}`);

export async function handleManageWorkspaceLabelFilter(params: ManageLabelFilterParams) {
  await initializeServices();
  const rawParams = params as unknown as Record<string, unknown>;

  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(params);
  const filterId = readAliasedString(rawParams, 'filter_id', 'filterId');
  const labelId = readAliasedString(rawParams, 'label_id', 'labelId');
  const data = typeof rawParams.data === 'object' && rawParams.data !== null
    ? rawParams.data as ManageLabelFilterParams['data']
    : undefined;
  const criteria = data?.criteria;
  const filterData = data && criteria ? {
    ...data,
    criteria: {
      ...criteria,
      from: unwrapGmailTextList(criteria.from),
      to: unwrapGmailTextList(criteria.to),
      subject: typeof criteria.subject === 'string' ? unwrapUntrusted(criteria.subject) : criteria.subject,
      hasWords: unwrapGmailTextList(criteria.hasWords),
      doesNotHaveWords: unwrapGmailTextList(criteria.doesNotHaveWords),
    },
  } : data;

  return accountManager.withTokenRenewal(email, async () => {
    try {
      const result = await gmailService.manageLabelFilter({
        action: params.action,
        email,
        ...(filterId ? { filterId } : {}),
        ...(labelId ? { labelId } : {}),
        ...(filterData ? { data: filterData } : {}),
      });
      if (result === undefined) return result;
      return wrapUntrustedJsonControls(result, 'google-workspace:gmail:label-filter',
        'filters' in result ? filterListControls : filterControls);
    } catch (error) {
      throw toMcpError(error, 'Failed to manage label filter');
    }
  });
}

// --- Individual Draft Operation Handlers ---
// These delegate to handleManageWorkspaceDraft with the appropriate action.

export async function handleListWorkspaceDrafts(params: { email?: string; page_token?: string }) {
  return handleManageWorkspaceDraft({ ...params, action: 'read' });
}

export async function handleGetWorkspaceDraft(params: { email?: string; draftId: string }) {
  return handleManageWorkspaceDraft({ ...params, action: 'read' });
}

export async function handleCreateWorkspaceDraft(params: Record<string, unknown>, context?: FileReadContext) {
  const { email, ...data } = params;
  return handleManageWorkspaceDraft({ email: email as string | undefined, action: 'create', data: data as ManageDraftParams['data'] }, context, ['attachments']);
}

export async function handleUpdateWorkspaceDraft(params: Record<string, unknown>, context?: FileReadContext) {
  const email = params.email as string | undefined;
  const draftId = readAliasedString(params, 'draft_id', 'draftId');
  const { draft_id: _draftIdSnake, draftId: _draftIdCamel, ...data } = params;
  return handleManageWorkspaceDraft({ email, action: 'update', draftId, data: data as ManageDraftParams['data'] }, context, ['attachments']);
}

export async function handleDeleteWorkspaceDraft(params: { email?: string; draft_id?: string; draftId?: string }) {
  const draftId = readAliasedString(params as unknown as Record<string, unknown>, 'draft_id', 'draftId');
  return handleManageWorkspaceDraft({ ...params, draftId, action: 'delete' });
}

export async function handleSendWorkspaceDraft(params: { email?: string; draft_id?: string; draftId?: string }) {
  const draftId = readAliasedString(params as unknown as Record<string, unknown>, 'draft_id', 'draftId');
  return handleManageWorkspaceDraft({ ...params, draftId, action: 'send' });
}

// --- Individual Attachment Operation Handlers ---
// These delegate to handleManageWorkspaceAttachment with the appropriate action.

export async function handleDownloadWorkspaceAttachment(params: { email?: string; source: 'email' | 'calendar'; message_id?: string; messageId?: string; filename: string }) {
  const messageId = readAliasedString(params as unknown as Record<string, unknown>, 'message_id', 'messageId');
  return handleManageWorkspaceAttachment({ ...params, messageId: messageId as string, action: 'download' });
}

export async function handleUploadWorkspaceAttachment(params: { email?: string; source: 'email' | 'calendar'; message_id?: string; messageId?: string; filename: string; mime_type?: string; mimeType?: string; content: string }) {
  const rawParams = params as unknown as Record<string, unknown>;
  const messageId = readAliasedString(rawParams, 'message_id', 'messageId');
  const mimeType = readAliasedString(rawParams, 'mime_type', 'mimeType');
  return handleManageWorkspaceAttachment({ ...params, messageId: messageId as string, mimeType, action: 'upload' });
}

export async function handleDeleteWorkspaceAttachment(params: { email?: string; source: 'email' | 'calendar'; message_id?: string; messageId?: string; filename: string }) {
  const messageId = readAliasedString(params as unknown as Record<string, unknown>, 'message_id', 'messageId');
  return handleManageWorkspaceAttachment({ ...params, messageId: messageId as string, action: 'delete' });
}

// --- Individual Label Operation Handlers ---
// These delegate to handleManageWorkspaceLabel with the appropriate action.

export async function handleListWorkspaceLabels(params: { email?: string }) {
  return handleManageWorkspaceLabel({ action: 'read', email: params.email || '' } as ManageLabelParams);
}

export async function handleGetWorkspaceLabel(params: { email?: string; label_id?: string; labelId?: string }) {
  const labelId = readAliasedString(params as unknown as Record<string, unknown>, 'label_id', 'labelId');
  return handleManageWorkspaceLabel({ action: 'read', email: params.email || '', labelId } as ManageLabelParams);
}

export async function handleCreateWorkspaceLabel(params: Record<string, unknown>) {
  const { email, message_list_visibility, messageListVisibility, label_list_visibility, labelListVisibility, ...rest } = params;
  return handleManageWorkspaceLabel({
    action: 'create',
    email: (email as string) || '',
    ...rest,
    ...(message_list_visibility !== undefined || messageListVisibility !== undefined
      ? { messageListVisibility: (message_list_visibility ?? messageListVisibility) as string }
      : {}),
    ...(label_list_visibility !== undefined || labelListVisibility !== undefined
      ? { labelListVisibility: (label_list_visibility ?? labelListVisibility) as string }
      : {}),
  } as unknown as ManageLabelParams);
}

export async function handleUpdateWorkspaceLabel(params: Record<string, unknown>) {
  const labelId = readAliasedString(params, 'label_id', 'labelId');
  const { email, label_id: _labelIdSnake, labelId: _labelIdCamel, message_list_visibility, messageListVisibility, label_list_visibility, labelListVisibility, ...rest } = params;
  return handleManageWorkspaceLabel({
    action: 'update',
    email: (email as string) || '',
    labelId,
    ...rest,
    ...(message_list_visibility !== undefined || messageListVisibility !== undefined
      ? { messageListVisibility: (message_list_visibility ?? messageListVisibility) as string }
      : {}),
    ...(label_list_visibility !== undefined || labelListVisibility !== undefined
      ? { labelListVisibility: (label_list_visibility ?? labelListVisibility) as string }
      : {}),
  } as unknown as ManageLabelParams);
}

export async function handleDeleteWorkspaceLabel(params: { email?: string; label_id?: string; labelId?: string }) {
  const labelId = readAliasedString(params as unknown as Record<string, unknown>, 'label_id', 'labelId');
  return handleManageWorkspaceLabel({ action: 'delete', email: params.email || '', labelId } as ManageLabelParams);
}

// --- Individual Label Filter Operation Handlers ---
// These delegate to handleManageWorkspaceLabelFilter with the appropriate action.

export async function handleListWorkspaceLabelFilters(params: { email?: string; label_id?: string; labelId?: string }) {
  const labelId = readAliasedString(params as unknown as Record<string, unknown>, 'label_id', 'labelId');
  return handleManageWorkspaceLabelFilter({ action: 'read', email: params.email || '', ...(labelId ? { labelId } : {}) } as ManageLabelFilterParams);
}

export async function handleCreateWorkspaceLabelFilter(params: Record<string, unknown>) {
  const labelId = readAliasedString(params, 'label_id', 'labelId');
  const { email, data } = params;
  return handleManageWorkspaceLabelFilter({ action: 'create', email: (email as string) || '', labelId, data } as ManageLabelFilterParams);
}

export async function handleUpdateWorkspaceLabelFilter(params: Record<string, unknown>) {
  const filterId = readAliasedString(params, 'filter_id', 'filterId');
  const labelId = readAliasedString(params, 'label_id', 'labelId');
  const { email, data } = params;
  return handleManageWorkspaceLabelFilter({ action: 'update', email: (email as string) || '', filterId, labelId, data } as ManageLabelFilterParams);
}

export async function handleDeleteWorkspaceLabelFilter(params: { email?: string; filter_id?: string; filterId?: string }) {
  const filterId = readAliasedString(params as unknown as Record<string, unknown>, 'filter_id', 'filterId');
  return handleManageWorkspaceLabelFilter({ action: 'delete', email: params.email || '', filterId } as ManageLabelFilterParams);
}

// --- Gmail Quick Action Handlers ---

interface GmailQuickActionParams {
  email?: string;
  message_id?: string;
  messageId?: string;
  message_ids?: string[];
  messageIds?: string[];
}

/**
 * Resolves messageId / messageIds into a single array.
 * At least one must be present.
 */
function resolveMessageIds(params: GmailQuickActionParams): string[] {
  const ids: string[] = [];
  if (params.message_id ?? params.messageId) ids.push((params.message_id ?? params.messageId) as string);
  if (params.message_ids ?? params.messageIds) ids.push(...((params.message_ids ?? params.messageIds) as string[]));
  if (ids.length === 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Missing required parameter: provide "message_id" (string) or "message_ids" (string array). ' +
      'Example: { "message_id": "18c5a2b3d4e5f6g7" } or { "message_ids": ["id1", "id2"] }'
    );
  }
  return ids;
}

export async function handleArchiveWorkspaceEmail(params: GmailQuickActionParams): Promise<McpToolResponse | string | object> {
  await initializeServices();
  const email = await resolveEmail(params);
  const ids = resolveMessageIds(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      for (const messageId of ids) {
        await gmailService.manageLabelAssignment({
          email,
          messageId,
          action: 'remove',
          labelIds: ['INBOX'],
        });
      }
      return ids.length === 1
        ? `Message ${ids[0]} archived successfully.`
        : `${ids.length} messages archived successfully.`;
    } catch (error) {
      throw toMcpError(error, 'Failed to archive email');
    }
  });
}

export async function handleTrashWorkspaceEmail(params: GmailQuickActionParams): Promise<McpToolResponse | string | object> {
  await initializeServices();
  const email = await resolveEmail(params);
  const ids = resolveMessageIds(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      for (const messageId of ids) {
        await gmailService.trashMessage(email, messageId);
      }
      return ids.length === 1
        ? `Message ${ids[0]} moved to trash.`
        : `${ids.length} messages moved to trash.`;
    } catch (error) {
      throw toMcpError(error, 'Failed to trash email');
    }
  });
}

export async function handleUntrashWorkspaceEmail(params: GmailQuickActionParams): Promise<McpToolResponse | string | object> {
  await initializeServices();
  const email = await resolveEmail(params);
  const ids = resolveMessageIds(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      for (const messageId of ids) {
        await gmailService.untrashMessage(email, messageId);
      }
      return ids.length === 1
        ? `Message ${ids[0]} restored from trash.`
        : `${ids.length} messages restored from trash.`;
    } catch (error) {
      throw toMcpError(error, 'Failed to untrash email');
    }
  });
}

export async function handleMarkWorkspaceEmailRead(params: GmailQuickActionParams): Promise<McpToolResponse | string | object> {
  await initializeServices();
  const email = await resolveEmail(params);
  const ids = resolveMessageIds(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      for (const messageId of ids) {
        await gmailService.manageLabelAssignment({
          email,
          messageId,
          action: 'remove',
          labelIds: ['UNREAD'],
        });
      }
      return ids.length === 1
        ? `Message ${ids[0]} marked as read.`
        : `${ids.length} messages marked as read.`;
    } catch (error) {
      throw toMcpError(error, 'Failed to mark email as read');
    }
  });
}

export async function handleMarkWorkspaceEmailUnread(params: GmailQuickActionParams): Promise<McpToolResponse | string | object> {
  await initializeServices();
  const email = await resolveEmail(params);
  const ids = resolveMessageIds(params);

  return accountManager.withTokenRenewal(email, async () => {
    try {
      for (const messageId of ids) {
        await gmailService.manageLabelAssignment({
          email,
          messageId,
          action: 'add',
          labelIds: ['UNREAD'],
        });
      }
      return ids.length === 1
        ? `Message ${ids[0]} marked as unread.`
        : `${ids.length} messages marked as unread.`;
    } catch (error) {
      throw toMcpError(error, 'Failed to mark email as unread');
    }
  });
}
