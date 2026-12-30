import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { getHubSpotClientAsync, HubSpotApiError, HubSpotWriteOutcomeUnknownError } from '../api/hubspot-client.js';
import {
  MarketingEmailContent, MarketingEmailId, MarketingEmailRecipients, MarketingEmailRevision,
  MarketingEmailSender, MarketingListFields, UnsentMarketingDraft,
} from '../api/response-schemas.js';
import {
  parseHubSpotError as parseSharedHubSpotError,
  summariseHubSpotApiError,
  type ParsedHubSpotError,
} from '../utils/error-parser.js';
import logger from '../utils/logger.js';
import {
  FORM_LITERAL_RULES,
  sanitizeHubSpotResponse,
} from '../sanitize.js';
import { assertMaxFanOut, assertNonEmptyIdList } from './input-limits.js';

/**
 * Parse HubSpot API error for AI-friendly messages
 */
function parseHubSpotError(
  error: unknown,
  context: { feature: string; operation: string; args?: unknown },
): ParsedHubSpotError {
  const sharedParsed = parseSharedHubSpotError(error, {
    objectType: context.operation === 'publish' ? 'marketing_publish' : context.feature,
    operation: context.operation,
    args: context.args,
  });
  if (
    'status' in sharedParsed ||
    sharedParsed.errorCode === 'REFRESH_TRANSIENT' ||
    sharedParsed.errorCode === 'REFRESH_RATE_LIMITED' ||
    sharedParsed.errorCode === 'REFRESH_MALFORMED_RESPONSE' ||
    sharedParsed.errorCode === 'REFRESH_LOCK_FAILED' ||
    sharedParsed.errorCode === 'TOKEN_PERSIST_FAILED'
  ) {
    return sharedParsed;
  }

  if (error instanceof HubSpotApiError) {
    if (error.statusCode === 403) return sharedParsed;

    // Authentication error
    if (error.statusCode === 401) {
      return {
        error: 'HubSpot authentication expired or invalid',
        errorCode: 'AUTH_EXPIRED',
        suggestion: 'Call list_hubspot_accounts to check status, then authenticate_hubspot_account to refresh.'
      };
    }
    
    // Not found
    if (error.statusCode === 404) {
      return {
        error: `${context.feature} not found`,
        errorCode: 'NOT_FOUND',
        suggestion: `Verify the ${context.feature} ID is correct.`
      };
    }
    
    return {
      error: 'HubSpot marketing API error',
      errorCode: 'API_ERROR',
      suggestion: 'Check the request parameters and try again.',
      details: summariseHubSpotApiError(error, { operation: context.operation })
    };
  }

  return sharedParsed.errorCode === 'UNKNOWN_ERROR'
    ? {
      error: 'Unexpected HubSpot marketing error',
      errorCode: 'UNKNOWN_ERROR',
      suggestion: 'An unexpected error occurred. Check HubSpot connection status.'
    }
    : sharedParsed;
}

// ===============================
// Forms Handlers
// ===============================

export async function handleListForms(args: { formTypes?: string[]; limit?: number; after?: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.listForms(args.limit || 20, args.after, args.formTypes);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:forms', FORM_LITERAL_RULES);

    logger.info(`Listed ${result.results.length} forms`);
    return {
      forms: sanitized.results,
      paging: sanitized.paging
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'forms', operation: 'list', args });
    logger.error(`List forms failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleGetForm(args: { formId: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getForm(args.formId);

    logger.info(`Retrieved form ${args.formId}: ${result.name}`);
    return sanitizeHubSpotResponse(result, 'hubspot:forms', FORM_LITERAL_RULES);
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'form', operation: 'get', args });
    logger.error(`Get form failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleGetFormSubmissions(args: { formId: string; limit?: number; after?: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getFormSubmissions(args.formId, args.limit || 20, args.after);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:forms/submissions', FORM_LITERAL_RULES);

    logger.info(`Retrieved ${result.results.length} submissions for form ${args.formId}`);
    return {
      submissions: sanitized.results,
      paging: sanitized.paging
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'form_submissions', operation: 'get', args });
    logger.error(`Get form submissions failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

// ===============================
// Analytics Handlers
// ===============================

export async function handleGetAnalyticsReport(args: {
  breakdownBy: string;
  timePeriod: string;
  startDate: string;
  endDate: string;
  limit?: number;
}) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getAnalyticsReport(
      args.breakdownBy,
      args.timePeriod,
      args.startDate,
      args.endDate,
      args.limit || 100
    );
    
    logger.info(`Retrieved analytics report: ${args.breakdownBy}/${args.timePeriod} from ${args.startDate} to ${args.endDate}`);
    return sanitizeHubSpotResponse(result, 'hubspot:analytics');
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'analytics', operation: 'get_report', args });
    logger.error(`Get analytics report failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

// ===============================
// Marketing Email Handlers
// ===============================

export async function handleListMarketingEmails(args: { limit?: number; after?: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.listMarketingEmails(args.limit || 20, args.after);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:marketing/emails');

    logger.info(`Listed ${result.results.length} marketing emails`);
    return {
      emails: sanitized.results,
      paging: sanitized.paging
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'marketing_emails', operation: 'list', args });
    logger.error(`List marketing emails failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleGetMarketingEmail(args: { emailId: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getMarketingEmail(args.emailId);

    logger.info(`Retrieved marketing email ${args.emailId}: ${result.name}`);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:marketing/emails');
    const content = MarketingEmailContent.safeParse(result.content);
    return content.success ? { ...sanitized, contentDigest: marketingContentDigest(result) } : sanitized;
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'marketing_email', operation: 'get', args });
    logger.error(`Get marketing email failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

function marketingContentDigest(email: Record<string, unknown>) {
  const { content, previewText, templatePath, subscriptionDetails } = email;
  const canonical = JSON.stringify({ content, previewText, templatePath, subscriptionDetails }, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

const audienceFlags = MarketingEmailRecipients.pick({ suppressGraymail: true, limitSendFrequency: true }).strip();
const reviewedHeader = z.object({
  updatedAt: MarketingEmailRevision,
  subject: z.string().regex(/\S/u),
  from: MarketingEmailSender,
});
const sendMarketingEmailArgs = reviewedHeader.merge(audienceFlags).extend({
  emailId: MarketingEmailId,
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  lists: MarketingListFields.refine(lists => lists.include.length > 0),
}).strict();
const providerSendFields = reviewedHeader.extend({
  sendOnPublish: z.literal(true),
  content: MarketingEmailContent.refine(content => Object.keys(content).length > 0),
});

function matchesMarketingLists(
  selected: z.infer<typeof MarketingEmailRecipients>['contactIlsLists'],
  lists: z.infer<typeof MarketingListFields>,
) {
  return isDeepStrictEqual([...(selected?.include ?? [])].sort(), [...lists.include].sort())
    && isDeepStrictEqual([...(selected?.exclude ?? [])].sort(), [...lists.exclude].sort());
}

const draftFields = z.object({
  name: z.string().regex(/\S/u),
  subject: z.string().regex(/\S/u),
  from: MarketingEmailSender,
  content: z.object({
    templatePath: z.string().min(1).optional(),
    plainTextVersion: z.string().optional(),
    widgets: z.record(MarketingEmailContent).optional(),
    flexAreas: z.record(MarketingEmailContent).optional(),
    widgetContainers: z.record(MarketingEmailContent).optional(),
  }).strict().refine(content => Object.keys(content).length > 0),
  audience: audienceFlags.extend({ lists: MarketingListFields }).strict(),
  subscriptionDetails: z.object({ subscriptionId: MarketingEmailId.optional(), officeLocationId: MarketingEmailId.optional() }).strict().optional(),
}).strict();
const draftArgs = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), draft: draftFields }).strict(),
  z.object({ operation: z.literal('update'), emailId: MarketingEmailId, draft: draftFields.partial() }).strict(),
  z.object({ operation: z.literal('delete'), emailId: MarketingEmailId }).strict(),
]);

class MarketingPreflightError extends Error {}

function readMarketingRecipients(to: unknown) {
  const parsed = MarketingEmailRecipients.safeParse(to);
  if (!parsed.success) {
    throw new MarketingPreflightError('Use HubSpot for individual recipients or exclusions, legacy or mixed lists, and other targeting this tool cannot verify.');
  }
  return parsed.data;
}

function isUnsentDraft(email: unknown, emailId?: string) {
  const draft = UnsentMarketingDraft.safeParse(email);
  return draft.success && (emailId === undefined || draft.data.id === emailId);
}

function assertUnsentDraft(email: Record<string, unknown>, emailId: string) {
  if (isUnsentDraft(email, emailId)) return;
  throw new MarketingPreflightError('Use HubSpot for scheduled or other emails outside ordinary unsent batch drafts.');
}

async function marketingPreflight<T>(prepare: () => Promise<T>) {
  try {
    return await prepare();
  } catch (error) {
    const parsed = error instanceof MarketingPreflightError || error instanceof z.ZodError
      ? {
          errorCode: 'INVALID_ARGUMENTS',
          error: error instanceof z.ZodError ? 'Invalid marketing email inputs.' : error.message,
          suggestion: 'Use the tool schema for supported draft fields and exact ILS IDs as strings.',
        }
      : parseHubSpotError(error, { feature: 'marketing_email', operation: 'get' });
    throw new Error(JSON.stringify({ ...parsed, writeOutcome: 'not_sent' }));
  }
}

async function marketingWrite<T>(
  operation: string, dispatch: () => Promise<T>, inspect?: () => Promise<string | undefined>,
) {
  try {
    return await dispatch();
  } catch (error) {
    if (error instanceof HubSpotWriteOutcomeUnknownError) {
      const currentStatus = await inspect?.().catch(() => 'Could not verify the current email status.');
      throw new Error(JSON.stringify({
        errorCode: 'SEND_OUTCOME_UNKNOWN',
        error: `HubSpot may have applied the ${operation}. Its outcome is unknown.`,
        currentStatus,
        suggestion: operation === 'create'
          ? 'Look in HubSpot for a draft with the requested name. Do not create another draft automatically.'
          : 'Check the email in HubSpot before taking any further action. Do not repeat this action automatically.',
        writeOutcome: 'unknown',
      }));
    }
    const parsed = parseHubSpotError(error, { feature: 'marketing_email', operation });
    const rejected = error instanceof HubSpotApiError;
    throw new Error(JSON.stringify({ ...parsed, writeOutcome: rejected ? 'rejected' : 'not_sent' }));
  }
}

export async function handleSendMarketingEmail(input: unknown, signal?: AbortSignal) {
  const { client, emailId } = await marketingPreflight(async () => {
    const reviewed = sendMarketingEmailArgs.parse(input);
    const client = await getHubSpotClientAsync();
    const email = await client.getMarketingEmail(reviewed.emailId, signal, true);
    assertUnsentDraft(email, reviewed.emailId);
    if (email.isTransactional !== false) {
      throw new MarketingPreflightError('HubSpot did not confirm this is a non-transactional draft. Use HubSpot to send it.');
    }
    const current = providerSendFields.safeParse(email);
    if (!current.success) {
      throw new MarketingPreflightError('Read the draft again and check that it is configured for immediate sending with a complete sender and content.');
    }
    const to = readMarketingRecipients(email.to);
    const { updatedAt, subject, from } = current.data;
    if (updatedAt !== reviewed.updatedAt || subject !== reviewed.subject ||
        !isDeepStrictEqual(from, reviewed.from) || marketingContentDigest(email) !== reviewed.contentDigest) {
      throw new MarketingPreflightError('The current draft revision, subject, sender or content differs from what was reviewed. Read the draft again.');
    }
    if (!matchesMarketingLists(to.contactIlsLists, reviewed.lists) ||
        to.suppressGraymail !== reviewed.suppressGraymail ||
        to.limitSendFrequency !== reviewed.limitSendFrequency) {
      throw new MarketingPreflightError('Read the draft again and review its current ILS list IDs and recipient flags.');
    }
    return { client, emailId: reviewed.emailId };
  });
  await marketingWrite('publish', () => client.publishMarketingEmail(emailId, signal), async () => {
    const email = await client.getMarketingEmail(emailId);
    if (email.id !== emailId) throw new Error('Different email returned');
    if (email.isPublished === true) return 'HubSpot now reports the email as published. Delivery is unverified.';
    if (email.state === 'DRAFT' && email.isPublished === false) return 'HubSpot still reports a draft. The write outcome remains unknown.';
    return 'HubSpot no longer reports an ordinary draft. Inspect its status in HubSpot.';
  });
  return { emailId, publishAccepted: true, message: 'HubSpot accepted the publish request. Delivery is unverified.' };
}

export async function handleMutateMarketingDraft(input: unknown, signal?: AbortSignal) {
  const { client, args, currentFlags, plainText } = await marketingPreflight(async () => {
    const args = draftArgs.parse(input);
    const plainText = args.operation === 'delete' ? undefined : args.draft.content?.plainTextVersion;
    if (args.operation === 'update' && !Object.keys(args.draft).length) {
      throw new MarketingPreflightError('Provide at least one draft field to update.');
    }
    const client = await getHubSpotClientAsync();
    let currentFlags: z.infer<typeof audienceFlags> = {};
    if (args.operation !== 'create') {
      const current = await client.getMarketingEmail(args.emailId, signal, true);
      assertUnsentDraft(current, args.emailId);
      if (args.operation === 'update') {
        if (args.draft.audience) {
          currentFlags = audienceFlags.parse(readMarketingRecipients(current.to === undefined ? {} : current.to));
        }
        for (const field of ['content', 'subscriptionDetails'] as const) {
          if (!args.draft[field]) continue;
          const existing = MarketingEmailContent.safeParse(field === 'subscriptionDetails' && current[field] === undefined ? {} : current[field]);
          if (!existing.success) throw new MarketingPreflightError(`Check the draft’s ${field} in HubSpot before editing it here.`);
          args.draft[field] = { ...existing.data, ...args.draft[field] };
        }
      }
    }
    return { client, args, currentFlags, plainText };
  });
  let currentStatus: string | undefined;
  return marketingWrite(args.operation, async () => {
    if (args.operation === 'delete') {
      await client.deleteMarketingDraft(args.emailId, signal);
      return { emailId: args.emailId, deleted: true };
    }
    const { audience, ...fields } = args.draft;
    const emailId = args.operation === 'update' ? args.emailId : undefined;
    const to = audience && {
      ...currentFlags, ...audienceFlags.parse(audience), contactIlsLists: audience.lists,
    };
    const draft = await client.saveMarketingDraft(emailId, {
      ...fields, ...(to ? { to } : {}),
      ...(args.operation === 'create' ? { state: 'DRAFT', subcategory: 'batch', sendOnPublish: true } : {}),
    }, signal);
    if (!isUnsentDraft(draft, emailId)) throw new HubSpotWriteOutcomeUnknownError();
    if (audience) {
      const recipients = MarketingEmailRecipients.safeParse(draft.to);
      if (!recipients.success || !matchesMarketingLists(recipients.data.contactIlsLists, audience.lists)) {
        throw new HubSpotWriteOutcomeUnknownError();
      }
    }
    if (plainText !== undefined && MarketingEmailContent.catch({}).parse(draft.content).plainTextVersion !== plainText) {
      currentStatus = `HubSpot returned draft ${draft.id}. Saving its plain text is unconfirmed.`;
      throw new HubSpotWriteOutcomeUnknownError();
    }
    return { emailId: draft.id, operation: args.operation, state: 'DRAFT' };
  }, async () => currentStatus);
}

export async function handleGetEmailStatistics(args: {
  startTimestamp?: string;
  endTimestamp?: string;
  emailIds?: string[];
}) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getEmailStatistics(
      args.startTimestamp,
      args.endTimestamp,
      args.emailIds
    );
    
    logger.info(`Retrieved email statistics${args.emailIds ? ` for ${args.emailIds.length} emails` : ''}`);
    return sanitizeHubSpotResponse(result, 'hubspot:marketing/emails');
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'marketing_emails', operation: 'get_statistics', args });
    logger.error(`Get email statistics failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

// ============================================================================
// LISTS/SEGMENTS HANDLERS
// ============================================================================

export async function handleListLists(args: { limit?: number; after?: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.listLists(args.limit || 20, args.after);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:lists');

    logger.info(`Listed ${result.results.length} lists/segments`);
    return {
      lists: sanitized.results,
      paging: sanitized.paging
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'lists', operation: 'list', args });
    logger.error(`List lists failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleGetList(args: { listId: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getList(args.listId);

    logger.info(`Retrieved list ${args.listId}: ${result.name}`);
    return sanitizeHubSpotResponse(result, 'hubspot:lists');
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'lists', operation: 'get', args });
    logger.error(`Get list failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleListListMembers(args: { listId: string; limit?: number; after?: string }) {
  try {
    const client = await getHubSpotClientAsync();
    const result = await client.getListMembers(args.listId, args.limit || 100, args.after);
    const sanitized = sanitizeHubSpotResponse(result, 'hubspot:lists');

    logger.info(`Retrieved ${result.results.length} members from list ${args.listId}`);
    return {
      members: sanitized.results,
      paging: sanitized.paging
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'lists', operation: 'get_members', args });
    logger.error(`Get list members failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleBatchReadContacts(args: { ids: string[]; properties?: string[] }) {
  assertMaxFanOut(args.ids, 'ids');

  try {
    const client = await getHubSpotClientAsync();
    const result = await client.batchReadContacts(args.ids, args.properties);

    logger.info(`Batch read ${result.results.length} contacts`);
    return {
      contacts: sanitizeHubSpotResponse(result.results, 'hubspot:crm/contacts')
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'contacts', operation: 'batch_read', args });
    logger.error(`Batch read contacts failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleAddListMembers(args: { listId: string; recordIds: string[] }) {
  assertNonEmptyIdList(args.recordIds, 'recordIds');
  assertMaxFanOut(args.recordIds, 'recordIds');

  try {
    const client = await getHubSpotClientAsync();
    await client.addListMembers(args.listId, args.recordIds);
    logger.info(`Added ${args.recordIds.length} record(s) to list ${args.listId}`);
    return {
      success: true,
      message: `Added ${args.recordIds.length} record(s) to list ${args.listId}.`
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'lists', operation: 'add_members', args });
    logger.error(`Add list members failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}

export async function handleRemoveListMembers(args: { listId: string; recordIds: string[] }) {
  assertNonEmptyIdList(args.recordIds, 'recordIds');
  assertMaxFanOut(args.recordIds, 'recordIds');

  try {
    const client = await getHubSpotClientAsync();
    await client.removeListMembers(args.listId, args.recordIds);
    logger.info(`Removed ${args.recordIds.length} record(s) from list ${args.listId}`);
    return {
      success: true,
      message: `Removed ${args.recordIds.length} record(s) from list ${args.listId}.`
    };
  } catch (error) {
    const parsed = parseHubSpotError(error, { feature: 'lists', operation: 'remove_members', args });
    logger.error(`Remove list members failed:`, parsed);
    throw new Error(JSON.stringify(parsed));
  }
}
