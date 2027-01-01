import { z } from 'zod';
import {
  getHubSpotClientAsync,
  HubSpotApiError,
  HubSpotWriteOutcomeUnknownError,
  type HubSpotClient,
} from '../api/hubspot-client.js';
import { getAccountManager } from '../modules/accounts/manager.js';
import { parseHubSpotError, type HubSpotErrorContext } from '../utils/error-parser.js';
import { sanitizeHubSpotResponse } from '../sanitize.js';
import logger from '../utils/logger.js';
import { MAX_FAN_OUT, MAX_STRING_BODY_LENGTH } from './input-limits.js';

export interface ListTicketThreadsArgs {
  ticketId: string;
  threadStatus?: 'OPEN' | 'CLOSED';
  limit?: number;
  after?: string;
  archived?: boolean;
}

export interface ListThreadMessagesArgs {
  threadId: string;
  limit?: number;
  after?: string;
}

export interface GetThreadMessageOriginalContentArgs {
  threadId: string;
  messageId: string;
}

const id = z.string().max(64).regex(/^[a-zA-Z0-9_-]+$/);
const recordId = z.string().max(64).regex(/^\d+$/);
const page = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  after: z.string().min(1).max(256).optional(),
});
const listThreads = page.extend({
  ticketId: id.optional(),
  inboxId: id.optional(),
  threadStatus: z.enum(['OPEN', 'CLOSED']).optional(),
  archived: z.boolean().optional(),
  latestMessageTimestampAfter: z.string().datetime({ offset: true }).optional(),
}).strict();
const threadContext = z.object({ threadId: id }).strict();
const text = z.string().max(MAX_STRING_BODY_LENGTH).refine(value => value.trim().length > 0);
const fileIds = z.array(recordId).max(MAX_FAN_OUT).optional();
const email = z.string().email().refine(value => !/[\s,;<>]/.test(value));
const reply = threadContext.extend({
  messageId: id,
  recipientActorId: z.string().min(1),
  recipientEmail: email,
  senderActorId: z.string().regex(/^A-\d+$/),
  channelId: z.literal('1002'),
  channelAccountId: id,
  subject: text.refine(value => !/[\r\n]/.test(value)),
  text,
  fileIds,
});
const note = threadContext.extend({ ticketId: recordId.optional(), text, fileIds });
const changeThread = z.union([
  threadContext.extend({ operation: z.literal('assign'), assigneeActorId: z.string().regex(/^[AL]-\d+$/) }),
  threadContext.extend({ operation: z.enum(['close', 'reopen', 'archive', 'restore', 'unassign']) }),
]);

class ConversationPreflightError extends Error {}

export class ConversationReplyRejectedError extends Error {
  // The tool server logs Errors before it builds the MCP result.
  #result;

  constructor(error: HubSpotApiError, draft: { subject: string; text: string }, ticketUrl?: string) {
    super('HubSpot rejected the reply. It was not sent.');
    const parsed = parseHubSpotError(error, { objectType: 'conversations_write', operation: 'reply_to_thread' });
    this.#result = {
      ...parsed,
      error: this.message,
      suggestion: `Offer the user the unsent draft to copy${ticketUrl ? ' and the verified ticket link' : ''}. Do not retry this reply or send it another way. For future replies, use this permission guidance: ${parsed.suggestion} ` +
        'If the conversation is in Help Desk, it requires Service Hub Professional or Enterprise and the signed-in person needs Service or Sales Access. Advanced Help Desk features require a Service Seat.',
      writeOutcome: 'rejected' as const,
      draft,
      ticketUrl,
    };
  }

  get result() {
    return this.#result;
  }
}

function parseArgs<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new ConversationPreflightError('Provide the required fields in the tool schema. Extra fields are rejected.');
  }
  return parsed.data;
}

export async function handleListTicketThreads(args: ListTicketThreadsArgs) {
  if (!args.ticketId) {
    throw new Error(
      JSON.stringify({
        errorCode: 'INVALID_ARGUMENTS',
        message: 'ticketId is required',
        suggestion: 'Pass the HubSpot ticket ID (numeric string).',
      })
    );
  }
  const { ticketId, threadStatus, limit, after, archived } = args;
  return handleListConversationThreads({ ticketId, threadStatus, limit, after, archived }, false);
}

export async function handleListConversationThreads(input: unknown, includeTicketAssociation = true) {
  return readConversation('list_threads', async () => {
    const { ticketId, ...filters } = parseArgs(listThreads, input);
    const client = await getHubSpotClientAsync();
    const { results, paging } = await client.listConversationThreads({
      ...filters,
      associatedTicketId: ticketId,
      association: includeTicketAssociation ? 'TICKET' : undefined,
    });
    return { results, paging };
  });
}

export async function handleListThreadMessages(args: ListThreadMessagesArgs) {
  if (!args.threadId) {
    throw new Error(
      JSON.stringify({
        errorCode: 'INVALID_ARGUMENTS',
        message: 'threadId is required',
        suggestion: 'Resolve the threadId from list_hubspot_ticket_threads first.',
      })
    );
  }
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.listConversationThreadMessages(args.threadId, {
      limit: args.limit,
      after: args.after,
    });
    return sanitizeHubSpotResponse(result, 'hubspot:conversations');
  } catch (error) {
    const parsed = parseHubSpotError(error, {
      objectType: 'conversations',
      operation: 'list_messages',
      args,
    });
    logger.error('list_hubspot_thread_messages failed:', parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

async function readConversation<T>(operation: string, run: () => Promise<T>) {
  try {
    return sanitizeHubSpotResponse(await run(), 'hubspot:conversations');
  } catch (error) {
    const parsed = error instanceof ConversationPreflightError
      ? { errorCode: 'INVALID_ARGUMENTS', error: error.message, suggestion: 'Check the tool inputs and thread details.' }
      : parseHubSpotError(error, { objectType: 'conversations', operation });
    throw new Error(JSON.stringify(parsed));
  }
}

async function writeConversation<T>(
  operation: string,
  signal: AbortSignal | undefined,
  prepare: () => Promise<() => Promise<T>>,
) {
  const context: HubSpotErrorContext = { objectType: 'conversations', operation };
  let dispatch: () => Promise<T>;
  try {
    signal?.throwIfAborted();
    dispatch = await prepare();
  } catch (error) {
    const parsed = error instanceof ConversationPreflightError
      ? { errorCode: 'INVALID_ARGUMENTS', error: error.message, suggestion: 'Check the tool inputs and thread details.' }
      : parseHubSpotError(error, context);
    throw new Error(JSON.stringify({
      ...parsed,
      ...('error' in parsed ? { error: `No write was sent. ${parsed.error}` } : {}),
      writeOutcome: 'not_sent',
    }));
  }

  try {
    return await dispatch();
  } catch (error) {
    if (error instanceof ConversationReplyRejectedError) throw error;
    if (error instanceof HubSpotWriteOutcomeUnknownError) {
      throw new Error(JSON.stringify({
        errorCode: 'SEND_OUTCOME_UNKNOWN',
        error: 'HubSpot may have applied the write. Its outcome is unknown.',
        suggestion: 'Check the thread or associated ticket in HubSpot to verify what happened. Do not repeat this action automatically.',
        writeOutcome: 'unknown',
      }));
    }

    if (error instanceof HubSpotApiError) {
      const parsed = [401, 403, 404, 429].includes(error.statusCode)
        ? parseHubSpotError(error, error.statusCode === 403 ? { ...context, objectType: 'conversations_write' } : context)
        : {
          errorCode: 'WRITE_REJECTED',
          error: `HubSpot rejected the write (HTTP ${error.statusCode}).`,
          suggestion: 'Check the thread and the connected account in HubSpot.',
        };
      throw new Error(JSON.stringify({ ...parsed, writeOutcome: 'rejected' }));
    }

    throw new Error(JSON.stringify({
      errorCode: 'WRITE_NOT_SENT',
      error: 'The write was stopped before it was sent to HubSpot.',
      suggestion: 'Check whether the call was cancelled or the connector request configuration is invalid.',
      writeOutcome: 'not_sent',
    }));
  }
}

async function verifiedThread(client: HubSpotClient, threadId: string, signal?: AbortSignal) {
  const thread = await client.getConversationThread(threadId, signal);
  if (thread.id !== threadId) throw new ConversationPreflightError('HubSpot returned a different thread.');
  return thread;
}

async function verifiedInboxType(
  client: HubSpotClient,
  thread: Awaited<ReturnType<typeof verifiedThread>>,
  signal?: AbortSignal,
) {
  const inbox = await client.getConversationInbox(thread.inboxId, signal);
  if (inbox.id !== thread.inboxId) throw new ConversationPreflightError('HubSpot returned a different inbox.');
  return inbox.type;
}

async function selectedSenderActor(client: HubSpotClient, signal?: AbortSignal) {
  const { hub_id: hubId, user_id: userId } = await client.getTokenInfo(signal);
  const savedHubId = await getAccountManager().getAccountHubId(client.accountKey);
  if (hubId !== savedHubId || !Number.isSafeInteger(hubId) || hubId <= 0) {
    throw new ConversationPreflightError('HubSpot did not verify the selected portal. Reconnect the selected HubSpot account.');
  }
  const senderActorId = userId && userId > 0 && Number.isSafeInteger(userId) ? `A-${userId}` : undefined;
  return { senderActorId, hubId };
}

export async function handleGetConversationThread(input: unknown, signal?: AbortSignal) {
  return readConversation('get_thread', async () => {
    const { threadId } = parseArgs(threadContext, input);
    const client = await getHubSpotClientAsync();
    const thread = await verifiedThread(client, threadId, signal);
    const inboxType = await verifiedInboxType(client, thread, signal);
    const { senderActorId } = await selectedSenderActor(client, signal);
    return { thread, inboxType, senderActorId };
  });
}

async function getAttachmentFiles(client: HubSpotClient, ids: string[] = [], signal?: AbortSignal) {
  const files = [];
  for (const id of new Set(ids)) {
    const file = await client.getFile(id, signal);
    if (file.id !== id || file.archived) {
      throw new ConversationPreflightError('HubSpot did not verify an active file for the attachment ID.');
    }
    files.push(file);
  }
  return files;
}

function attachmentUrl(value: string | undefined) {
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new ConversationPreflightError('HubSpot did not return a usable HTTPS file URL for the reply attachment.');
  }
  return url.href;
}

function fileAttachment(fileId: string) {
  return { type: 'FILE' as const, fileId };
}

function plainTextNoteHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;').replace(/\r\n|\r|\n/g, '<br>');
}

export async function handleReplyToConversation(input: unknown, signal?: AbortSignal) {
  return writeConversation('reply_to_thread', signal, async () => {
    const args = parseArgs(reply, input);
    const client = await getHubSpotClientAsync();
    const thread = await verifiedThread(client, args.threadId, signal);
    if (thread.archived || thread.status !== 'OPEN') {
      throw new ConversationPreflightError('The thread must be open before sending a reply.');
    }
    const message = await client.getConversationMessage(args.threadId, args.messageId, signal);
    if (message.type !== 'MESSAGE' || message.direction !== 'INCOMING' || message.channelId !== args.channelId) {
      throw new ConversationPreflightError("Use the ID of the customer's incoming email in this thread (type MESSAGE, direction INCOMING), not a later reply, note or status change.");
    }
    if (message.id !== args.messageId || message.conversationsThreadId !== args.threadId ||
        message.channelAccountId !== args.channelAccountId) {
      throw new ConversationPreflightError('The pinned incoming message did not match the thread and email channel account.');
    }
    const [sender] = message.senders;
    const destination = sender?.deliveryIdentifier;
    if (message.senders.length !== 1 || sender?.actorId !== args.recipientActorId ||
        destination?.type !== 'HS_EMAIL_ADDRESS' || !email.safeParse(destination.value).success ||
        destination.value !== args.recipientEmail) {
      throw new ConversationPreflightError('The pinned message did not verify the specified recipient actor and email address.');
    }
    const { senderActorId, hubId } = await selectedSenderActor(client, signal);
    if (senderActorId !== args.senderActorId) {
      throw new ConversationPreflightError('The selected HubSpot connection did not verify the specified sender.');
    }
    const attachments = (await getAttachmentFiles(client, args.fileIds, signal))
      .map(file => fileAttachment(attachmentUrl(file.url)));

    return async () => {
      const receipt = await client.createConversationMessage(args.threadId, {
        type: 'MESSAGE',
        text: args.text,
        subject: args.subject,
        senderActorId,
        channelId: args.channelId,
        channelAccountId: message.channelAccountId,
        recipients: [{
          actorId: args.recipientActorId,
          recipientField: 'TO',
          deliveryIdentifiers: [{ type: 'HS_EMAIL_ADDRESS', value: destination.value }],
        }],
        attachments,
      }, signal).catch((error: unknown) => {
        if (!(error instanceof HubSpotApiError) || error.statusCode !== 403) throw error;
        const ticketId = recordId.safeParse(thread.threadAssociations?.associatedTicketId);
        const ticketUrl = ticketId.success ? `https://app.hubspot.com/contacts/${hubId}/record/0-5/${ticketId.data}` : undefined;
        throw new ConversationReplyRejectedError(error, { subject: args.subject, text: args.text }, ticketUrl);
      });
      return { threadId: args.threadId, messageId: receipt.id };
    };
  });
}

export async function handleAddConversationNote(input: unknown, signal?: AbortSignal) {
  return writeConversation<
    { threadId: string; commentId: string } | { threadId: string; ticketId: string; noteId: string }
  >('add_internal_note', signal, async () => {
    const args = parseArgs(note, input);
    const client = await getHubSpotClientAsync();
    const thread = await verifiedThread(client, args.threadId, signal);
    if (thread.archived) throw new ConversationPreflightError('The thread must be restored before adding a note.');
    const inboxType = await verifiedInboxType(client, thread, signal);
    if (inboxType === 'INBOX' && args.ticketId !== undefined) {
      throw new ConversationPreflightError('Omit the ticket ID for a Conversations Inbox comment.');
    }
    if (inboxType === 'INBOX') {
      const files = await getAttachmentFiles(client, args.fileIds, signal);
      return async () => {
        const receipt = await client.createConversationMessage(args.threadId, {
          type: 'COMMENT',
          text: args.text,
          attachments: files.map(file => fileAttachment(file.id)),
        }, signal);
        return { threadId: args.threadId, commentId: receipt.id };
      };
    }

    const { ticketId } = args;
    if (!ticketId || thread.threadAssociations?.associatedTicketId !== ticketId) {
      throw new ConversationPreflightError('Specify the ticket ID that HubSpot shows as associated with this Help Desk thread.');
    }
    const files = await getAttachmentFiles(client, args.fileIds, signal);
    return async () => {
      const result = await client.createObjectWithAssociations('notes', {
        hs_note_body: plainTextNoteHtml(args.text),
        hs_timestamp: new Date().toISOString(),
        ...(files.length > 0 ? { hs_attachment_ids: files.map(file => file.id).join(';') } : {}),
      }, [{ to: { id: ticketId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 228 }] }],
      { signal, singleWrite: true });
      if (!recordId.safeParse(result.id).success) throw new HubSpotWriteOutcomeUnknownError();
      return { threadId: args.threadId, ticketId, noteId: result.id };
    };
  });
}

export async function handleChangeConversationThread(input: unknown, signal?: AbortSignal) {
  return writeConversation('change_thread', signal, async () => {
    const { threadId, ...change } = parseArgs(changeThread, input);
    const client = await getHubSpotClientAsync();
    return async () => {
      await client.changeConversationThread(threadId, change, signal);
      return { threadId, operation: change.operation };
    };
  });
}

export async function handleGetThreadMessageOriginalContent(
  args: GetThreadMessageOriginalContentArgs
) {
  if (!args.threadId || !args.messageId) {
    throw new Error(
      JSON.stringify({
        errorCode: 'INVALID_ARGUMENTS',
        message: 'threadId and messageId are both required',
        suggestion:
          'Use this tool only when a message returned from list_hubspot_thread_messages has truncationStatus indicating truncation.',
      })
    );
  }
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getConversationThreadMessageOriginalContent(
      args.threadId,
      args.messageId
    );
    return sanitizeHubSpotResponse(result, 'hubspot:conversations');
  } catch (error) {
    const parsed = parseHubSpotError(error, {
      objectType: 'conversations',
      operation: 'get_message_original_content',
      args,
    });
    logger.error('get_hubspot_thread_message_original_content failed:', parsed);
    throw new Error(JSON.stringify(parsed));
  }
}
