import { buildComposeSend } from '../resources/compose-message-template.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import {
  errorJson,
  isRateLimitError,
  parseSlackPermalink,
  rateLimitedErrorJson,
  isHeldRefusal,
  rateLimitedPartial,
  rateLimitRetryAfterSeconds,
  sanitizeErrorMessage,
  slackTsToDatetime,
  withErrorHandling,
} from '../utils.js';
import type { DmRecipient } from '../types.js';
import { getSlackClient, getSlackReaderClient, getSlackUserClient, getSlackAppIdentity } from '../client.js';
import {
  enrichMessageWithUserInfo,
  extractUserIdsFromMessages,
  mapSlackFiles,
  resolveAuthedUserId,
  DM_SAFETY_GUIDANCE,
  INTENDED_RECIPIENT_SCHEMA,
  isPersonTarget,
  peopleListTarget,
  resolveChannelId,
  resolveSendTarget,
  SEND_TARGET_DESCRIPTION,
  resolveUserIdsToCache,
  SLACK_USER_ID,
  SLACK_USER_PROFILE_SOURCE,
  withOwnBotMentionsAsPlainText,
} from '../helpers.js';
import { notConnectedJson } from './auth.js';
import { wrapUntrusted } from '../untrusted-content.js';

const RESPONSE_FORMAT_ENUM = z.enum(['concise', 'detailed']).optional();

/**
 * `ui://` resource URI the compose_slack_message iframe is served under. The
 * shared compose-app template posts `post_slack_message` when the user clicks
 * Send; the HTML twin lives in src/resources/compose-message-template.ts
 * (generated from the shared compose-app package, drift-gated).
 */
export const COMPOSE_MESSAGE_RESOURCE_URI = 'ui://slack/compose-message';

const ANSI_ESCAPE_SEQUENCE_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const HTML_TAG_PATTERN = /<[^>]*>/g;

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sanitizeViewSummaryPart(value: string): string {
  return value.replace(ANSI_ESCAPE_SEQUENCE_PATTERN, '').replace(HTML_TAG_PATTERN, '').trim();
}

function normalizeSlackUserId(userId: string): string {
  return userId.trim().toUpperCase();
}

/** A message's recipient as a send result shows it; profile names stay enveloped. */
function recipientJson(person: DmRecipient) {
  return {
    user_id: person.user_id,
    real_name: wrapUntrusted(person.real_name, SLACK_USER_PROFILE_SOURCE),
    display_name: wrapUntrusted(person.display_name, SLACK_USER_PROFILE_SOURCE),
    ...(person.email ? { email: person.email } : {}),
  };
}

function selfDmRedirectJson(channel: string, recipientUserId: string): string {
  return errorJson({
    error: 'Self-DM message NOT sent.',
    action_required:
      'Use send_myself_a_note instead. It notifies you with a direct message from the Slack app, and it is separate from your own Slack notes-to-self space.',
    next_step: 'send_myself_a_note',
    channel,
    actual_recipient: recipientUserId,
  });
}

function unknownAuthedUserJson(channel: string): string {
  return errorJson({
    error: 'Could not verify whether this DM is your own self-DM, so the message was NOT sent.',
    action_required:
      'Reconnect Slack via authenticate_slack_workspace so your Slack user identity can be verified before sending DMs.',
    next_step: 'authenticate_slack_workspace',
    channel,
  });
}

const EXPECTED_USER_ID = SLACK_USER_ID.optional()
  .describe('Require this exact posting user and send the supplied text unchanged.');
const AS_APP = z.boolean().optional().describe('Send only as your own Slack app, never as you. Fails if the app cannot post. Not for group DMs. Editable drafts always send as you.');

function appSendRefusal(appKind: 'own' | 'shared', target?: string): string | undefined {
  if (appKind !== 'own') return errorJson({
    error: 'Sending as the app requires your own Slack app connection.',
    action_required: 'Select a workspace connected through your own Slack app.', next_step: 'list_slack_workspaces',
  });
  if (target && peopleListTarget(target)) return errorJson({
    error: 'The Slack app cannot send group DMs.',
    action_required: 'Use a channel or one recipient.', next_step: 'list_slack_channels',
  });
}

function literalSendError(code: string, error: string): string {
  return errorJson({
    code, error,
    action_required: 'Check the Slack sender and message before requesting delivery again.',
    next_step: 'list_slack_workspaces',
  });
}

// Slack cuts a message longer than this many characters and still answers ok,
// so a longer literal message could never be delivered as approved.
const SLACK_MAX_MESSAGE_CHARS = 40_000;

async function checkLiteralSend(client: WebClient, text: string, expectedUserId: string): Promise<string | undefined> {
  if ([...text].length > SLACK_MAX_MESSAGE_CHARS) {
    return literalSendError('text_too_long', `The message is longer than Slack's ${SLACK_MAX_MESSAGE_CHARS.toLocaleString('en-US')}-character limit, so Slack would cut it.`);
  }
  const userId = await resolveAuthedUserId(client);
  if (!userId) return literalSendError('sender_unverified', 'Could not verify the posting Slack user.');
  if (userId !== expectedUserId) {
    return literalSendError('sender_mismatch', 'The posting Slack user differs from the expected user.');
  }
  const protectedText = await withOwnBotMentionsAsPlainText(text, true);
  if (protectedText === undefined) {
    return literalSendError('bot_identity_unverified', 'Could not verify which Slack mentions would notify this app.');
  }
  if (protectedText !== text) {
    return literalSendError('text_would_change', 'This message mentions the connected Slack app and would be rewritten before posting.');
  }
}

const literalPostReceipt = z.object({
  ok: z.literal(true),
  channel: z.string(),
  ts: z.string().regex(/^\d+\.\d+$/),
  message: z.object({ user: SLACK_USER_ID, bot_id: z.undefined(), thread_ts: z.string().optional() }),
});

const TRUNCATED = 'message_truncated';

/** Slack reports a cut message as a warning on an ok answer, in `warning` or `response_metadata.warnings`. */
function reportsTruncation(result: unknown): boolean {
  const answer = result as { warning?: unknown; response_metadata?: { warnings?: unknown } } | undefined;
  const warning = answer?.warning;
  const warnings = answer?.response_metadata?.warnings;
  return (typeof warning === 'string' && warning.split(',').includes(TRUNCATED))
    || (Array.isArray(warnings) && warnings.includes(TRUNCATED));
}

function confirmsLiteralPost(result: unknown, channel: string, userId: string, threadTs?: string): boolean {
  if (reportsTruncation(result)) return false;
  const receipt = literalPostReceipt.safeParse(result).data;
  return receipt?.channel === channel && receipt.message.user === userId && receipt.message.thread_ts === threadTs;
}

function literalPostUnconfirmed(): string {
  return errorJson({
    code: 'delivery_unconfirmed',
    error: 'Slack did not confirm delivery as requested.',
    action_required: 'Check the destination in Slack before requesting delivery again.',
    next_step: 'check_slack_destination',
  });
}

function withLiteralSend<T extends { expected_user_id?: string }>(
  send: (args: T, markDispatched: () => void) => Promise<string>,
) {
  return async (args: T, extra: unknown): Promise<CallToolResult> => {
    let dispatched = false;
    const result = await withErrorHandling<T>((input) => send(input, () => { dispatched = true; }))(args, extra);
    if (args.expected_user_id === undefined || dispatched) return result;

    // Both the explicit refusals and the shared error handler emit connector-owned JSON.
    const content = result.content[0];
    if (content?.type !== 'text') return result;
    const structuredContent = { ...JSON.parse(content.text), status: 'not_executed' };
    return { isError: true, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
  };
}

// ---------------------------------------------------------------------
// Search backend selection: Real-Time Search API with silent legacy fallback
// ---------------------------------------------------------------------
// Slack's Real-Time Search API (`assistant.search.context`, launched Feb
// 2026) superseded legacy `search.messages` — Slack's own usage guidelines
// say "DON'T use the legacy `search:read` scope and related search.messages".
// But RTS requires the granular `search:read.*` scopes, which a connected
// Slack app may not have been granted yet (granting them is the host's OAuth
// consent decision, not something this connector can force). So the backend
// is probed per workspace: the first search call tries RTS; a scope/feature
// refusal flips the process to the legacy endpoint.
//
// THE FALLBACK IS SILENT TO THE USER, AND DELIBERATELY SO (2026-09-12).
// It used to attach a prose `search_backend_note` to every legacy response —
// "DEPRECATED BACKEND IN USE … reconnect Slack with the granular
// search:read.public/private/im/mpim scopes." A model read that note and
// relayed it as an instruction to a user who was already connected. The
// instruction could not work: whether those scopes are requested at all is
// fixed by the installing app's configuration, so re-running the connect flow
// re-requests the same set and ends in the same state. Granting them is an
// app-configuration change, not something the person asking can do.
//
// The fallback itself is CORRECT — given the scopes the token holds, legacy
// `search.messages` is the right path and its results are complete. So the
// degradation is an operator concern, not the user's: it stays in telemetry
// (the stderr line below) and in the machine-readable `search_backend` field,
// and nothing in the response prescribes an action to whoever reads it.
//
// The general rule this earns: before a message tells someone to redo an
// action, check that the action can change the condition being reported.

type SearchBackend = 'assistant.search.context' | 'search.messages';

/**
 * Slack error codes that mean "RTS cannot work with this token/install" (as
 * opposed to transient failures, which must surface as errors). On any of
 * these we cache the legacy backend for the process lifetime; re-auth with
 * the granular scopes restarts the probe because the cache is keyed by team
 * and a token-refresh does not add scopes.
 *
 * Every code in this set must be INSTALLATION- or WORKSPACE-scoped —
 * otherwise one crafted query that triggers a resource-specific refusal would
 * poison backend selection for every later search in the process. That is why
 * `access_denied` is deliberately NOT here: Slack can return it for
 * query- or resource-specific denials, not just installation capability, so
 * it surfaces as an ordinary error instead of pinning the process to legacy.
 */
const RTS_FALLBACK_ERROR_CODES: ReadonlySet<string> = new Set([
  'missing_scope',
  'not_allowed_token_type',
  'feature_not_enabled',
  'deprecated_endpoint',
  'method_deprecated',
]);

/**
 * RTS is cursor-paginated with a tight per-user rate limit (~10 req/min), so
 * satisfying a legacy-style `page` parameter costs one API call per page.
 * Deep walks are capped; beyond the cap the deepest fetched page is returned
 * with `page_walk_truncated: true`.
 */
const MAX_RTS_PAGE_WALKS = 5;

const searchBackendCache = new Map<string, SearchBackend>();

/** Test-only: reset the per-workspace backend probe cache. */
export function _resetSearchBackendCache(): void {
  searchBackendCache.clear();
}

function slackErrorDataCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const data = (err as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const code = (data as { error?: unknown }).error;
  return typeof code === 'string' ? code : null;
}

interface MessageSearchQuery {
  query: string;
  count: number;
  sort: 'score' | 'timestamp';
  sort_dir?: 'asc' | 'desc';
  page: number;
}

/** Backend-neutral projection of one search hit (legacy search.messages shape). */
interface NormalizedSearchMatch {
  ts?: string;
  channel?: { id?: string; name?: string };
  user?: string;
  text?: string;
  permalink?: string;
}

interface MessageSearchResult {
  matches: NormalizedSearchMatch[];
  total: number;
  page: number;
  pageCount: number;
  hasMore: boolean;
  backend: SearchBackend;
  /** Slack error code that forced the legacy fallback, when observed. */
  fallbackReason?: string;
  pageWalkTruncated?: boolean;
  /** Set when Slack refused a later page for rate limit: `matches` holds every page fetched before it. */
  partial?: NonNullable<ReturnType<typeof rateLimitedPartial>>;
}

interface RtsSearchMessage {
  author_user_id?: string;
  channel_id?: string;
  channel_name?: string;
  message_ts?: string;
  content?: string;
  permalink?: string;
}

interface RtsSearchResponse {
  results?: { messages?: RtsSearchMessage[] };
  response_metadata?: { next_cursor?: string };
}

async function searchViaRealTimeSearch(
  userClient: WebClient,
  opts: MessageSearchQuery,
): Promise<Omit<MessageSearchResult, 'backend' | 'fallbackReason'>> {
  const limit = Math.min(opts.count, 20); // RTS caps `limit` at 20.
  let cursor: string | undefined;
  let page = 0;
  let data: RtsSearchResponse = {};
  const fetched: RtsSearchMessage[] = [];
  let partial: MessageSearchResult['partial'];
  do {
    // `assistant.search.context` has no typed WebClient method in this SDK
    // version; apiCall posts to the same /api/<method> endpoint.
    try {
      data = (await userClient.apiCall('assistant.search.context', {
        query: opts.query,
        limit,
        sort: opts.sort,
        ...(opts.sort_dir ? { sort_dir: opts.sort_dir } : {}),
        // Ask for every conversation type so results match the legacy "search
        // everywhere the user can see" semantics. A token missing one of the
        // granular scopes gets missing_scope → loud legacy fallback.
        channel_types: 'public_channel,private_channel,mpim,im',
        ...(cursor ? { cursor } : {}),
      })) as unknown as RtsSearchResponse;
    } catch (error) {
      // Refused on the first page: nothing found yet, so it stays an error.
      partial = page > 0 ? rateLimitedPartial(error) : undefined;
      if (!partial) throw error;
      break;
    }
    page += 1;
    fetched.push(...(data.results?.messages ?? []));
    const nextCursor = data.response_metadata?.next_cursor;
    cursor = nextCursor ? nextCursor : undefined;
  } while (page < opts.page && cursor && page < MAX_RTS_PAGE_WALKS);
  // A walk Slack refused part way returns every match it fetched; otherwise
  // only the page reached, as before.
  const rawMessages = partial ? fetched : data.results?.messages ?? [];
  return {
    matches: rawMessages.map((m) => ({
      ts: m.message_ts,
      channel: { id: m.channel_id, name: m.channel_name },
      user: m.author_user_id,
      text: m.content,
      permalink: m.permalink,
    })),
    // RTS returns no total hit count; the number of matches returned is the
    // only honest figure available.
    total: rawMessages.length,
    page,
    // While search is held there is no next page to offer.
    pageCount: cursor && !partial ? page + 1 : page,
    hasMore: Boolean(cursor) && !partial,
    ...(page < opts.page ? { pageWalkTruncated: true } : {}),
    ...(partial ? { partial } : {}),
  };
}

/** Fields both search tools add when a Real-Time Search page walk stopped short of the page asked for. */
function pageWalkFields(result: MessageSearchResult, requestedPage: number | undefined): Record<string, unknown> {
  if (!result.pageWalkTruncated) return {};
  return {
    page_walk_truncated: true,
    page_walk_note: result.partial
      ? `Slack stopped the page walk after page ${result.page} of the requested page ${requestedPage}; showing every result from pages 1 to ${result.page}.`
      : `Real-Time Search is cursor-paginated; deep page walks are capped. Showing page ${result.page} of the requested page ${requestedPage}.`,
  };
}

async function searchViaLegacySearchMessages(
  userClient: WebClient,
  opts: MessageSearchQuery,
): Promise<Omit<MessageSearchResult, 'backend' | 'fallbackReason'>> {
  const result = await userClient.search.messages({
    query: opts.query,
    count: opts.count,
    sort: opts.sort,
    sort_dir: opts.sort_dir,
    page: opts.page,
  });
  const rawMatches = result.messages?.matches || [];
  const pageCount = result.messages?.paging?.pages || 1;
  return {
    matches: rawMatches.map((m) => ({
      ts: m.ts,
      channel: m.channel,
      user: m.user,
      text: m.text,
      permalink: m.permalink,
    })),
    total: result.messages?.total || 0,
    page: opts.page,
    pageCount,
    hasMore: opts.page < pageCount,
  };
}

export async function runMessageSearch(
  userClient: WebClient,
  opts: MessageSearchQuery,
): Promise<MessageSearchResult> {
  const cacheKey = process.env.SLACK_TEAM_ID ?? 'default';
  let fallbackReason: string | undefined;
  if (searchBackendCache.get(cacheKey) !== 'search.messages') {
    try {
      const rts = await searchViaRealTimeSearch(userClient, opts);
      searchBackendCache.set(cacheKey, 'assistant.search.context');
      return { ...rts, backend: 'assistant.search.context' };
    } catch (err) {
      const code = slackErrorDataCode(err);
      if (!code || !RTS_FALLBACK_ERROR_CODES.has(code)) throw err;
      searchBackendCache.set(cacheKey, 'search.messages');
      fallbackReason = code;
      // Operator telemetry only — never surfaced to the user or the model.
      // States the actual remedy: the scopes must be added to the Slack app's
      // configuration AND to the host's OAuth request before any reconnect can
      // acquire them. "Reconnect" alone is not the remedy and is not suggested.
      console.error(
        `[slack-mcp] Real-Time Search (assistant.search.context) unavailable for this workspace (${code}); ` +
          'falling back to legacy search.messages for this process. Results are complete; this is an ' +
          'app-configuration matter. Enabling RTS requires the granular search:read.public/private/im/mpim ' +
          'scopes in both the Slack app manifest and the host OAuth request, after which a reconnect can grant them.',
      );
    }
  }
  const legacy = await searchViaLegacySearchMessages(userClient, opts);
  return { ...legacy, backend: 'search.messages', ...(fallbackReason ? { fallbackReason } : {}) };
}

// `searchBackendNote()` was REMOVED on 2026-09-12. It returned the prose blob
// a model relayed to the user as a reconnect instruction they could not act
// on (see the header note above). There is no replacement: the backend choice
// is reported by the machine-readable `search_backend` field and by the stderr
// line in `runMessageSearch`, and neither prescribes an action.
//
// If RTS availability ever becomes something a user CAN change, surface it in
// a settings surface addressed to the workspace admin — not in a tool result
// narrated mid-answer to whoever happened to ask a question.


export function registerMessageTools(server: McpServer): void {
  // ---------------------------------------------------------------------
  // search_slack_messages
  // ---------------------------------------------------------------------
  server.registerTool(
    'search_slack_messages',
    {
      description: `Search messages across all channels in the Slack workspace.

Requires user authorization. Uses Slack's Real-Time Search API
(assistant.search.context) when the connected app has the granular
search:read.* scopes; otherwise falls back to legacy search.messages, whose
results are equally complete. The search_backend field records which one ran;
it is diagnostic only. Do not mention the backend, the fallback or Slack scopes
to the user, and never suggest reconnecting Slack because of it — none of it is
theirs to change. Supports Slack search modifiers:
- from:@username   — Messages from a specific user
- in:#channel      — Messages in a specific channel
- before:YYYY-MM-DD / after:YYYY-MM-DD — Date filters
- has:link / has:reaction — Content filters

Set to_me=true to prepend "to:@<your_username>" automatically. query may be
left out when to_me, after or before is set.`,
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe('Search query (supports Slack modifiers). May be left out when to_me, after or before is set.'),
        count: z.number().int().min(1).max(100).optional(),
        // Slack-API name models send; count wins when both are given.
        max_results: z.number().int().min(1).max(100).optional().describe('Alias for count.'),
        // Top-level date filters, translated to Slack's after:/before: query
        // modifiers so they reach whichever search backend runs.
        after: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Only messages after this date (YYYY-MM-DD) — same as the after: modifier.'),
        before: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Only messages before this date (YYYY-MM-DD) — same as the before: modifier.'),
        sort: z.enum(['score', 'timestamp']).optional(),
        sort_dir: z.enum(['asc', 'desc']).optional(),
        page: z.number().int().min(1).optional(),
        to_me: z.boolean().optional(),
        response_format: RESPONSE_FORMAT_ENUM,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Search requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant search scopes.',
          next_step: 'authenticate_slack_workspace',
        });
      }

      const parts = [(args.query ?? '').trim()];
      if (args.after) parts.push(`after:${args.after}`);
      if (args.before) parts.push(`before:${args.before}`);
      if (args.to_me) {
        const authResult = await userClient.auth.test();
        // Searching without the to: restriction would answer a different question.
        if (!authResult.user) {
          return errorJson({
            error: 'Could not resolve your Slack identity, so messages to you cannot be searched.',
            action_required: 'Retry later, or search with from:/in: modifiers instead of to_me.',
            next_step: 'search_slack_messages',
          });
        }
        parts.unshift(`to:@${authResult.user}`);
      }
      const query = parts.filter(Boolean).join(' ');
      if (!query) {
        return errorJson({
          error: 'Nothing to search: give a search term or a filter (to_me, after or before).',
          action_required: 'Call search_slack_messages again with query, to_me, after or before.',
          next_step: 'search_slack_messages',
        });
      }
      const result = await runMessageSearch(userClient, {
        query,
        count: args.count ?? args.max_results ?? 20,
        sort: args.sort || 'score',
        sort_dir: args.sort_dir,
        page: args.page || 1,
      });
      const isConcise = args.response_format === 'concise';
      const rawMatches = result.matches;
      const userIds = extractUserIdsFromMessages(rawMatches);
      const userNames = await resolveUserIdsToCache(userIds);
      const matches = rawMatches.map((m) =>
        enrichMessageWithUserInfo({
          ts_slack: m.ts,
          ts: m.ts,
          ts_iso: m.ts ? slackTsToDatetime(m.ts) : undefined,
          channel: m.channel,
          user: m.user,
          text: wrapUntrusted(m.text, 'slack:search-messages'),
          ...(isConcise ? {} : { permalink: m.permalink }),
        }),
      );
      return JSON.stringify({
        ok: true,
        ...userNames,
        messages: matches,
        total: result.total,
        page: result.page,
        pageCount: result.pageCount,
        search_backend: result.backend,
        hasMore: result.hasMore || result.partial !== undefined,
        ...(result.hasMore
          ? { hint: 'More results available. Use page parameter to fetch next page.' }
          : {}),
        ...pageWalkFields(result, args.page),
        ...result.partial,
      });
    }),
  );

  // ---------------------------------------------------------------------
  // get_slack_saved_messages
  // ---------------------------------------------------------------------
  server.registerTool(
    'get_slack_saved_messages',
    {
      description: `Get messages you've saved for later in Slack.

Uses Slack search with the is:saved modifier (Real-Time Search API when the
connected app has the granular search:read.* scopes, otherwise legacy
search.messages — the search_backend field records which one ran, and is
diagnostic only; do not mention it or Slack scopes to the user, and never
suggest reconnecting Slack because of it).
Additional filters: in:#channel, from:@username, before:/after:DATE, has:link, has:reaction.`,
      inputSchema: z.object({
        query: z.string().optional(),
        count: z.number().int().min(1).max(100).optional(),
        sort: z.enum(['score', 'timestamp']).optional(),
        sort_dir: z.enum(['asc', 'desc']).optional(),
        page: z.number().int().min(1).optional(),
        response_format: RESPONSE_FORMAT_ENUM,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Saved messages require user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant search scopes.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      let userQuery = (args.query || '').trim();
      const query = userQuery.toLowerCase().includes('is:saved')
        ? userQuery
        : `is:saved ${userQuery}`.trim();
      const result = await runMessageSearch(userClient, {
        query,
        count: args.count || 20,
        sort: args.sort || 'timestamp',
        sort_dir: args.sort_dir || 'desc',
        page: args.page || 1,
      });
      const isConcise = args.response_format === 'concise';
      const rawMatches = result.matches;
      const userIds = extractUserIdsFromMessages(rawMatches);
      const userNames = await resolveUserIdsToCache(userIds);
      const matches = rawMatches.map((m) =>
        enrichMessageWithUserInfo({
          ts_slack: m.ts,
          ts: m.ts,
          ts_iso: m.ts ? slackTsToDatetime(m.ts) : undefined,
          channel: m.channel,
          user: m.user,
          text: wrapUntrusted(m.text, 'slack:search-messages-to-me'),
          ...(isConcise ? {} : { permalink: m.permalink }),
        }),
      );
      return JSON.stringify({
        ok: true,
        ...userNames,
        messages: matches,
        total: result.total,
        page: result.page,
        pageCount: result.pageCount,
        search_backend: result.backend,
        hasMore: result.hasMore || result.partial !== undefined,
        ...(result.hasMore
          ? { hint: 'More results available. Use page parameter to fetch next page.' }
          : {}),
        ...pageWalkFields(result, args.page),
        ...result.partial,
        // An incomplete walk has not looked everywhere, so it cannot say there are none.
        ...(result.total === 0 && !result.partial
          ? { note: 'No saved messages found. Save messages in Slack using "Save for later".' }
          : {}),
      });
    }),
  );

  // ---------------------------------------------------------------------
  // get_slack_message_by_link
  // ---------------------------------------------------------------------
  server.registerTool(
    'get_slack_message_by_link',
    {
      description: `Retrieve a Slack message from its permalink URL.

Supports standard permalinks (workspace.slack.com/archives/...), thread permalinks
(?thread_ts=...), and app URLs (app.slack.com/client/...). For thread messages,
returns the message and surrounding thread context (set include_thread=false to skip).

Messages may include files[] (attachments — each with id, name, mimetype, size);
use download_slack_file with files[].id to download an attachment.

When the linked message is a thread parent, the response includes reply_count;
call get_slack_thread_replies (with the parent ts) to read the replies.

Prefers user token (broader read access to public channels).`,
      inputSchema: z.object({
        url: z.string().url().describe('Slack message permalink URL'),
        include_thread: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const reader = await getSlackReaderClient();
      if (!reader) return notConnectedJson();
      const parsed = parseSlackPermalink(args.url);
      if (!parsed) {
        return errorJson({
          error: 'Invalid Slack message URL',
          action_required: 'Provide a Slack permalink URL (right-click a message → Copy link).',
          next_step: 'retry_with_valid_url',
          supported_formats: [
            'https://workspace.slack.com/archives/CHANNEL/pTIMESTAMP',
            'https://app.slack.com/client/TEAM/CHANNEL/pTIMESTAMP',
            'Thread URLs with ?thread_ts=... parameter',
          ],
        });
      }
      const includeThread = args.include_thread !== false;
      if (parsed.threadTs) {
        let cursor: string | undefined;
        let pagesSearched = 0;
        const MAX_PAGES = 5;
        const threadContext: Array<{
          ts_slack?: string;
          ts_iso?: string;
          user?: string;
          text?: string;
          bot_id?: string;
          subtype?: string;
          files?: Array<{ id?: string; name?: string; mimetype?: string; size?: number }>;
        }> = [];
        let found: (typeof threadContext)[number] | undefined;
        let partial: ReturnType<typeof rateLimitedPartial>;
        do {
          let result;
          try {
            result = await reader.conversations.replies({
              channel: parsed.channelId,
              ts: parsed.threadTs,
              limit: 100,
              cursor,
            });
          } catch (error) {
            // Refused after the first page: return the thread read so far. With
            // include_thread=false nothing read so far is returned, so it stays an error.
            partial = pagesSearched > 0 && includeThread ? rateLimitedPartial(error) : undefined;
            if (!partial) throw error;
            break;
          }
          const pageMessages = (result.messages || []).map((m) => ({
            ts_slack: m.ts,
            ts_iso: m.ts ? slackTsToDatetime(m.ts) : undefined,
            user: m.user,
            text: wrapUntrusted(m.text, 'slack:get-message-by-permalink:thread'),
            bot_id: (m as unknown as { bot_id?: string }).bot_id,
            subtype: (m as unknown as { subtype?: string }).subtype,
            files: mapSlackFiles(m),
          }));
          found = pageMessages.find((m) => m.ts_slack === parsed.messageTs);
          if (includeThread) threadContext.push(...pageMessages);
          if (found) break;
          cursor = result.response_metadata?.next_cursor || undefined;
          pagesSearched += 1;
        } while (cursor && pagesSearched < MAX_PAGES);

        if (partial) {
          // The walk only stops early before the linked reply is found.
          const userNames = await resolveUserIdsToCache(extractUserIdsFromMessages(threadContext));
          return JSON.stringify({
            ok: true,
            ...userNames,
            url: args.url,
            channel: parsed.channelId,
            is_thread_reply: true,
            thread_ts_slack: parsed.threadTs,
            thread_ts_iso: slackTsToDatetime(parsed.threadTs),
            requested_ts: parsed.messageTs,
            message: null,
            linked_message_found: false,
            thread_context: threadContext.map((m) => enrichMessageWithUserInfo(m)),
            ...partial,
            incomplete_note: `The linked reply was not reached: thread_context holds only the earlier replies. ${partial.incomplete_note}`,
          });
        }

        if (!found) {
          return errorJson({
            error: 'Message not found in thread',
            action_required:
              'The thread may be deeper than the scanned replies. Use get_slack_thread_replies with pagination.',
            next_step: 'get_slack_thread_replies',
            channel: parsed.channelId,
            requested_ts: parsed.messageTs,
            thread_ts_slack: parsed.threadTs,
          });
        }
        const allMessages = includeThread ? threadContext : [found];
        const userIds = extractUserIdsFromMessages(allMessages);
        const userNames = await resolveUserIdsToCache(userIds);
        return JSON.stringify({
          ok: true,
          ...userNames,
          url: args.url,
          channel: parsed.channelId,
          is_thread_reply: true,
          thread_ts_slack: parsed.threadTs,
          thread_ts_iso: slackTsToDatetime(parsed.threadTs),
          message: enrichMessageWithUserInfo(found),
          ...(includeThread
            ? { thread_context: threadContext.map((m) => enrichMessageWithUserInfo(m)) }
            : {}),
        });
      }

      const result = await reader.conversations.history({
        channel: parsed.channelId,
        latest: parsed.messageTs,
        oldest: parsed.messageTs,
        inclusive: true,
        limit: 1,
      });
      const message = result.messages?.[0];
      if (!message || message.ts !== parsed.messageTs) {
        return errorJson({
          error: 'Message not found',
          action_required: 'Verify the permalink is correct and the bot has access to the channel.',
          next_step: 'list_slack_channels',
          channel: parsed.channelId,
          requested_ts: parsed.messageTs,
        });
      }
      const msgForEnrich = {
        ts_slack: message.ts,
        ts_iso: message.ts ? slackTsToDatetime(message.ts) : undefined,
        user: message.user,
        text: wrapUntrusted(message.text, 'slack:get-message-by-permalink'),
        bot_id: (message as unknown as { bot_id?: string }).bot_id,
        subtype: (message as unknown as { subtype?: string }).subtype,
        files: mapSlackFiles(message),
      };
      const userIds = extractUserIdsFromMessages([msgForEnrich]);
      const userNames = await resolveUserIdsToCache(userIds);
      return JSON.stringify({
        ok: true,
        ...userNames,
        url: args.url,
        channel: parsed.channelId,
        is_thread_reply: false,
        message: enrichMessageWithUserInfo(msgForEnrich),
        thread_ts_slack: message.thread_ts,
        thread_ts_iso: message.thread_ts ? slackTsToDatetime(message.thread_ts) : undefined,
        reply_count: message.reply_count,
      });
    }),
  );

  // ---------------------------------------------------------------------
  // send_myself_a_note
  // ---------------------------------------------------------------------
  server.registerTool(
    'send_myself_a_note',
    {
      description: `Send yourself a Slack note that actually notifies you.

This sends a direct message from the Slack app to you, so Slack treats it as a real
notification. It is separate from your own self-DM "notes to self" space — same idea,
different conversation, fewer mysteriously silent messages.

PARAMETER: text. Use text, not message, note, or channel.`,
      inputSchema: z
        .object({
          text: z.string().min(1).describe('Note text to send to yourself. Use the text parameter, not message or note.'),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    withErrorHandling(async (args) => {
      const botClient = await getSlackClient();
      if (!botClient) {
        return errorJson({
          error: 'Sending yourself a note requires Slack bot authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace so the Slack app can send the notified DM.',
          next_step: 'authenticate_slack_workspace',
        });
      }

      const authedUserId = await resolveAuthedUserId();
      if (!authedUserId) {
        return errorJson({
          error: 'Could not determine your Slack user ID.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace so the Slack app knows where to send your notified note.',
          next_step: 'authenticate_slack_workspace',
        });
      }

      // Bot-token post: no own-bot-mention rewrite needed, because a host's
      // search for the person's mentions of its bot only matches messages
      // sent as the person (see withOwnBotMentionsAsPlainText).
      const result = await botClient.chat.postMessage({
        channel: authedUserId,
        text: args.text,
      });
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        ts_slack: result.ts,
        ts_iso: result.ts ? slackTsToDatetime(result.ts) : undefined,
        note: 'Sent to yourself as a notified direct message from the Slack app.',
      });
    }, {
      tokenRole: 'bot',
      authRefusalResolution: "Slack refused the app's authorization for this workspace, so this note could not be sent. Other Slack actions may still work. Reconnecting Slack may restore it.",
    }),
  );

  // ---------------------------------------------------------------------
  // compose_slack_message
  // ---------------------------------------------------------------------
  // Returns an editable draft the host renders as an interactive compose view
  // (the compose-message iframe). Performs no chat.postMessage itself — the
  // iframe invokes post_slack_message when the user clicks Send. Registered
  // WITHOUT withErrorHandling: it does no send I/O, and its InvalidParams
  // validation must surface as-is rather than as an auth-flavoured retry
  // envelope. A person target is bound to their user ID before the form opens.
  server.registerTool(
    'compose_slack_message',
    {
      description: `Open an inline editable message compose form before sending to Slack. Use this when the user wants to write or send a Slack message so they can review and edit it first. Does NOT send directly — the form posts the message (via post_slack_message) when the user clicks Send.

PARAMETERS: target, text. For a direct message, target is the person: their user ID (U…) or email. The form shows their name and sends to their DM. For one group DM with several people, target lists their user IDs or emails, comma-separated. A DM channel ID (D…) is refused, because it does not say who the message is for.`,
      inputSchema: z
        .object({
          target: z
            .string()
            .min(1)
            .describe(SEND_TARGET_DESCRIPTION),
          text: z.string().min(1).describe('Message text (supports Slack markdown)'),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args): Promise<CallToolResult> => {
        const target = typeof args.target === 'string' ? args.target.trim() : '';
        const text = typeof args.text === 'string' ? args.text : '';
        if (target.length === 0 || text.trim().length === 0) {
          throw new McpError(
            ErrorCode.InvalidParams,
            'compose_slack_message requires a non-empty "target" (channel or person) and "text". Provide both so the editable draft has content for the user to review.',
          );
        }

        // A DM draft is bound to a person through the same resolver the send
        // uses (and the same client), so it is refused here, before the user
        // writes anything, if it could not be sent. The person's name is only a
        // label the form shows; the form sends their user ID.
        let people: DmRecipient[] | undefined;
        if (isPersonTarget(target) || target.startsWith('D')) {
          const refused = (refusal: string): CallToolResult => ({
            content: [{ type: 'text', text: refusal }],
            isError: true,
          });
          try {
            const userClient = await getSlackUserClient();
            if (!userClient) {
              return refused(
                errorJson({
                  error: 'Sending messages requires user authorization.',
                  action_required: 'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
                  next_step: 'authenticate_slack_workspace',
                }),
              );
            }
            const resolution = await resolveSendTarget(userClient, target);
            if (!resolution.ok) return refused(resolution.refusal);
            people = resolution.people ?? (resolution.person ? [resolution.person] : undefined);
          } catch (err) {
            if (isRateLimitError(err)) {
              return refused(
                rateLimitedErrorJson(
                  'Could not check who this message is for: Slack is rate-limiting look-ups. No draft was opened.',
                  rateLimitRetryAfterSeconds(err),
                  {},
                  isHeldRefusal(err),
                ),
              );
            }
            const message = err instanceof Error ? err.message : String(err);
            return refused(
              errorJson({
                error: `Could not check who this message is for: ${sanitizeErrorMessage(message)}`,
                action_required: 'Try again, or use lookup_user_by_email to confirm the person first.',
                next_step: 'lookup_user_by_email',
              }),
            );
          }
        }

        // The name comes from the person's Slack profile, and every carrier of
        // this result reaches the model, so it stays enveloped everywhere; the
        // form strips the envelope when it renders the name. The summary and the
        // fallback name the person by user ID instead of carrying the name.
        const recipientIds = people?.map((p) => p.user_id).join(',');
        const recipientLabel = people
          ? wrapUntrusted(people.map((p) => p.real_name || p.display_name).join(', '), SLACK_USER_PROFILE_SOURCE)
          : undefined;
        const structuredContent = people
          ? { target: recipientIds, text, recipient_label: recipientLabel }
          : { target, text };
        const modelVisibleTarget = people ? `${recipientLabel ?? recipientIds} (${recipientIds})` : target;

        const shownTarget = people
          ? `the ${people.length > 1 ? 'group DM' : 'direct message'} with ${recipientIds}`
          : target;
        const viewSummaryTarget = truncateText(sanitizeViewSummaryPart(shownTarget), 120);
        const viewSummary = truncateText(`Slack message draft to ${viewSummaryTarget || '(no target)'}.`, 280);
        const fallbackTarget = truncateText(shownTarget, 256);
        const fallbackText = truncateText(text, 5_000);

        return {
          content: [
            {
              type: 'text',
              text: `Drafting a Slack message to ${modelVisibleTarget}\n\n${JSON.stringify(structuredContent)}\n\n[View: ${COMPOSE_MESSAGE_RESOURCE_URI}]`,
            },
          ],
          _meta: {
            ui: {
              resourceUri: COMPOSE_MESSAGE_RESOURCE_URI,
              presentation: 'primary',
              viewSummary,
              viewRoleLabel: 'Slack message',
              send: buildComposeSend(structuredContent),
              structuredFallback: {
                kind: 'plain',
                payload: {
                  markdown: `Message to ${fallbackTarget}:\n\n${fallbackText}`,
                },
              },
            },
          },
          structuredContent,
        };
    },
  );

  // ---------------------------------------------------------------------
  // post_slack_message
  // ---------------------------------------------------------------------
  server.registerTool(
    'post_slack_message',
    {
      description: `Post a message to a Slack channel or person. Set as_app to require sending as your own Slack app.

PREVIEW FIRST: If the person, or instructions you are following, ask to see, preview or approve the message before it is sent, do not call this tool; show it as an editable draft instead, and post only when they send it.

${DM_SAFETY_GUIDANCE}

PARAMETERS: channel, text, intended_recipient, as_app. Do not use channel_id or message —
these are not the parameter names.

By default, messages are posted as you and are editable in Slack.`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe(SEND_TARGET_DESCRIPTION),
          text: z.string().min(1).describe('Message text (supports Slack markdown)'),
          intended_recipient: INTENDED_RECIPIENT_SCHEMA,
          expected_user_id: EXPECTED_USER_ID,
          as_app: AS_APP,
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withLiteralSend(async (args, markDispatched) => {
      const expectedUserId = args.expected_user_id;
      if (args.as_app && expectedUserId !== undefined) {
        return literalSendError('sender_is_app', 'This message requests sending as the Slack app.');
      }
      const app = args.as_app ? await getSlackAppIdentity() : undefined;
      if (app) {
        const refusal = appSendRefusal(app.appKind, args.channel);
        if (refusal) return refusal;
      }
      const userClient = await getSlackUserClient({ forLiteralDelivery: expectedUserId !== undefined });
      if (!userClient) {
        return errorJson({
          ...(expectedUserId !== undefined ? { code: 'sender_unverified' } : {}),
          error: 'Posting messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      if (expectedUserId !== undefined) {
        const refusal = await checkLiteralSend(userClient, args.text, expectedUserId);
        if (refusal) return refusal;
      }
      const resolution = await resolveSendTarget(userClient, args.channel, args.intended_recipient, expectedUserId);
      if (!resolution.ok) return resolution.refusal;
      const { channelId, person: dmRecipient, people: groupRecipients } = resolution;
      if (dmRecipient) {
        const authedUserId = expectedUserId ?? await resolveAuthedUserId();
        if (!authedUserId) return unknownAuthedUserJson(channelId);
        if (normalizeSlackUserId(dmRecipient.user_id) === normalizeSlackUserId(authedUserId)) {
          return selfDmRedirectJson(channelId, dmRecipient.user_id);
        }
      }

      const text = expectedUserId === undefined ? await withOwnBotMentionsAsPlainText(args.text) : args.text;
      const client = app ? await getSlackClient() : userClient;
      if (!client) return errorJson({
        error: 'Posting as the app requires bot authorization.',
        action_required: 'Reconnect Slack to grant chat:write.', next_step: 'authenticate_slack_workspace',
      });
      markDispatched();
      const result = await client.chat.postMessage({ channel: app && dmRecipient ? dmRecipient.user_id : channelId, text });
      if (expectedUserId !== undefined && !confirmsLiteralPost(result, channelId, expectedUserId)) {
        return literalPostUnconfirmed();
      }
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        ts_slack: result.ts,
        ts_iso: result.ts ? slackTsToDatetime(result.ts) : undefined,
        ...(expectedUserId !== undefined ? { user_id: expectedUserId } : {}),
        text: wrapUntrusted(result.message?.text, 'slack:post-message'),
        ...(dmRecipient ? { recipient: recipientJson(dmRecipient) } : {}),
        ...(groupRecipients ? { recipients: groupRecipients.map(recipientJson) } : {}),
        note: app ? wrapUntrusted(`Posted as ${app.appName ?? 'your app'}.`, 'slack:post-note') : dmRecipient
          ? `Message sent to ${wrapUntrusted(dmRecipient.display_name || dmRecipient.real_name, SLACK_USER_PROFILE_SOURCE) ?? 'DM recipient'}. Posted as you.`
          : groupRecipients
            ? `Message sent to one group DM with ${groupRecipients.length} people. Posted as you.`
            : 'Posted as you — you can edit this message in Slack.',
      });
    }),
  );

  // ---------------------------------------------------------------------
  // reply_to_slack_thread
  // ---------------------------------------------------------------------
  server.registerTool(
    'reply_to_slack_thread',
    {
      description: `Reply to an existing message thread in Slack. By default, a personal app replies as its bot and falls back to replying as you if Slack returns not_in_channel. Shared apps reply as you. If the app can't see a private channel or DM, nothing is posted and the reason is returned. Set as_app to require sending as your own Slack app.

PREVIEW FIRST: If the person, or instructions you are following, ask to see, preview or approve the reply before it is sent, do not call this tool; show it as an editable draft instead, and post only when they send it.

PARAMETERS: channel, thread_ts, text, as_app. The thread_ts comes from ts_slack /
thread_ts_slack on a message returned by get_slack_channel_history.`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe('Channel — channel ID or #channel-name'),
          thread_ts: z
            .string()
            .min(1)
            .describe(
              'Parent message timestamp — input key is thread_ts (not ts or timestamp). Use ts_slack value from get_slack_channel_history.',
            ),
          text: z.string().min(1).describe('Reply text'),
          expected_user_id: EXPECTED_USER_ID,
          as_app: AS_APP,
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withLiteralSend(async (args, markDispatched) => {
      const expectedUserId = args.expected_user_id;
      if (args.as_app && expectedUserId !== undefined) {
        return literalSendError('sender_is_app', 'This reply requests sending as the Slack app.');
      }
      const app = await getSlackAppIdentity();
      const ownApp = app.appKind === 'own';
      if (expectedUserId !== undefined && ownApp) {
        return literalSendError('sender_is_app', 'This Slack connection replies to threads as the app.');
      }
      if (args.as_app) {
        const refusal = appSendRefusal(app.appKind);
        if (refusal) return refusal;
      }
      const client = ownApp
        ? await getSlackClient()
        : await getSlackUserClient({ forLiteralDelivery: expectedUserId !== undefined });
      if (!client) {
        return errorJson({
          ...(expectedUserId !== undefined ? { code: 'sender_unverified' } : {}),
          error: ownApp ? 'Replying as the app requires bot authorization.' : 'Replying to threads requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      if (expectedUserId !== undefined) {
        const refusal = await checkLiteralSend(client, args.text, expectedUserId);
        if (refusal) return refusal;
      }
      const channelId = await resolveChannelId(args.channel);
      const post = {
        channel: channelId,
        thread_ts: args.thread_ts,
        text: expectedUserId === undefined ? await withOwnBotMentionsAsPlainText(args.text) : args.text,
      };
      const appName = app.appName ?? 'your app';
      const invitation = app.botUsername ? `invite it with /invite @${app.botUsername}` : 'invite the app to this channel';
      let note = ownApp
        ? wrapUntrusted(`Replied as ${appName}.`, 'slack:reply-note')
        : 'Replied as you — you can edit this message in Slack.';
      let result;
      try {
        markDispatched();
        result = await client.chat.postMessage(post);
      } catch (error) {
        const code = (error as { data?: { error?: string } })?.data?.error;
        if (args.as_app && (code === 'not_in_channel' || code === 'channel_not_found')) {
          const reason = code === 'not_in_channel' ? "isn't in this channel" : "isn't in this channel or can't see it";
          const invite = app.botUsername ? invitation : 'use /invite followed by the app’s @handle';
          const hint = `To reply here, ${invite}. To message the person directly, use post_slack_message with as_app: true.`;
          return errorJson({
            code,
            error: `Not sent: ${wrapUntrusted(appName, 'slack:reply-note')} ${reason}.`,
            action_required: wrapUntrusted(hint, 'slack:reply-note') ?? hint,
            next_step: 'invite_app_to_channel',
          });
        }
        if (ownApp && expectedUserId === undefined && code === 'channel_not_found') {
          const hint = app.botUsername
            ? `In a private channel, ask the person to add it with /invite @${app.botUsername}. In a DM, or if they'd rather, ask whether to post it as them instead, as a new message and not in the thread.`
            : `In a private channel, ask the person to invite the app. In a DM, or if they'd rather, ask whether to post it as them instead, as a new message and not in the thread.`;
          return errorJson({
            code: 'channel_not_found',
            error: `Not sent: ${wrapUntrusted(appName, 'slack:reply-note')} isn't in this channel or can't see it.`,
            action_required: wrapUntrusted(hint, 'slack:reply-note') ?? hint,
            next_step: 'invite_app_to_channel',
          });
        }
        if (expectedUserId !== undefined || !ownApp || code !== 'not_in_channel') throw error;
        const userClient = await getSlackUserClient();
        if (!userClient) {
          return errorJson({
            error: 'The app is not in this channel, and posting as you requires user authorization.',
            action_required: 'Invite the app to this channel, or reconnect Slack to grant chat:write.',
            next_step: 'authenticate_slack_workspace',
          });
        }
        try {
          result = await userClient.chat.postMessage(post);
        } catch (userError) {
          if ((userError as { data?: { error?: string } })?.data?.error !== 'not_in_channel') throw userError;
          const hint = app.botUsername
            ? `Ask the person to join the channel, or to have someone in it add the app with /invite @${app.botUsername}.`
            : 'Ask the person to join the channel, or to have someone in it invite the app.';
          return errorJson({
            code: 'not_in_channel',
            error: `Not sent: neither ${wrapUntrusted(appName, 'slack:reply-note')} nor you are in this channel.`,
            action_required: wrapUntrusted(hint, 'slack:reply-note') ?? hint,
            next_step: 'invite_app_to_channel',
          });
        }
        note = wrapUntrusted(`Posted as you because ${appName} isn't in this channel; ${invitation}`, 'slack:reply-note');
      }
      if (expectedUserId !== undefined && !confirmsLiteralPost(result, channelId, expectedUserId, args.thread_ts)) {
        return literalPostUnconfirmed();
      }
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        ts_slack: result.ts,
        ts_iso: result.ts ? slackTsToDatetime(result.ts) : undefined,
        ...(expectedUserId !== undefined ? { user_id: expectedUserId, thread_ts_slack: args.thread_ts } : {}),
        note,
      });
    }),
  );

  // ---------------------------------------------------------------------
  // schedule_slack_message
  // ---------------------------------------------------------------------
  server.registerTool(
    'schedule_slack_message',
    {
      description: `Schedule a message to be posted at a future time.

post_at is a Unix timestamp in SECONDS (not ms). Max 30 scheduled messages per
channel per 5 minutes. Max 120 days in advance.

${DM_SAFETY_GUIDANCE}`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe(SEND_TARGET_DESCRIPTION),
          text: z.string().min(1).describe('Message text (supports Slack markdown)'),
          post_at: z
            .number()
            .int()
            .min(1)
            .describe('Unix timestamp IN SECONDS (not ms) for when to post'),
          intended_recipient: INTENDED_RECIPIENT_SCHEMA,
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Scheduling messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      const resolution = await resolveSendTarget(userClient, args.channel, args.intended_recipient);
      if (!resolution.ok) return resolution.refusal;
      const { channelId, person: dmRecipient } = resolution;
      if (dmRecipient) {
        const authedUserId = await resolveAuthedUserId();
        if (!authedUserId) return unknownAuthedUserJson(channelId);
        if (normalizeSlackUserId(dmRecipient.user_id) === normalizeSlackUserId(authedUserId)) {
          return errorJson({
            error: 'Scheduled self-note NOT created.',
            action_required:
              'Scheduled self-notes are not supported yet. Use send_myself_a_note for an immediate notified note, or schedule to a channel.',
            next_step: 'send_myself_a_note',
            channel: channelId,
            actual_recipient: dmRecipient.user_id,
          });
        }
      }
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (args.post_at < nowSeconds) {
        return errorJson({
          error: 'post_at must be in the future',
          action_required:
            'Use a Unix timestamp in SECONDS that is greater than the current time.',
          next_step: 'retry_with_future_timestamp',
          received: args.post_at,
          current_time: nowSeconds,
        });
      }
      if (args.post_at > nowSeconds * 1000) {
        return errorJson({
          error: 'post_at appears to be in milliseconds, not seconds',
          action_required: `Convert to seconds — try ${Math.floor(args.post_at / 1000)} instead.`,
          next_step: 'retry_with_seconds',
          received: args.post_at,
        });
      }
      const result = await userClient.chat.scheduleMessage({
        channel: channelId,
        text: await withOwnBotMentionsAsPlainText(args.text),
        post_at: args.post_at,
      });
      const scheduledFor = new Date(args.post_at * 1000).toISOString();
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        scheduled_message_id: result.scheduled_message_id,
        post_at: args.post_at,
        post_at_iso: scheduledFor,
        message: `Message scheduled for ${scheduledFor}`,
      });
    }),
  );

  // ---------------------------------------------------------------------
  // list_scheduled_slack_messages
  // ---------------------------------------------------------------------
  server.registerTool(
    'list_scheduled_slack_messages',
    {
      description: `List your pending scheduled messages (optionally filtered to one channel).

Returns each message's scheduled_message_id — pass it to
delete_scheduled_slack_message to cancel one before it posts.`,
      inputSchema: z
        .object({
          channel: z
            .string()
            .optional()
            .describe('Optional channel filter — channel ID or #channel-name'),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z
            .string()
            .optional()
            .describe('Pagination cursor from a previous response (next_cursor).'),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Listing scheduled messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      const channelId = args.channel ? await resolveChannelId(args.channel) : undefined;
      const result = await userClient.chat.scheduledMessages.list({
        ...(channelId ? { channel: channelId } : {}),
        limit: args.limit || 50,
        ...(args.cursor ? { cursor: args.cursor } : {}),
      });
      const scheduled = (result.scheduled_messages || []).map((m) => ({
        scheduled_message_id: m.id,
        channel: m.channel_id,
        post_at: m.post_at,
        post_at_iso: m.post_at ? new Date(m.post_at * 1000).toISOString() : undefined,
        // The scheduled text is the calling user's own draft, but it round-
        // trips through Slack and may embed quoted external content — wrap it
        // like every other Slack-sourced string (invariant #6).
        text: wrapUntrusted(m.text, 'slack:scheduled-message'),
      }));
      const nextCursor = result.response_metadata?.next_cursor || undefined;
      return JSON.stringify({
        ok: true,
        scheduled_messages: scheduled,
        count: scheduled.length,
        ...(nextCursor
          ? {
              next_cursor: nextCursor,
              hint: 'More scheduled messages available. Pass next_cursor as cursor to fetch the next page.',
            }
          : {}),
        ...(scheduled.length === 0
          ? { note: 'No pending scheduled messages. Create one with schedule_slack_message.' }
          : {}),
      });
    }),
  );

  // ---------------------------------------------------------------------
  // delete_scheduled_slack_message
  // ---------------------------------------------------------------------
  server.registerTool(
    'delete_scheduled_slack_message',
    {
      description: `Cancel a scheduled message before it posts.

Get the scheduled_message_id from list_scheduled_slack_messages (or from the
schedule_slack_message response). This cannot be undone — the message will
never be sent.`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe('Channel the message was scheduled to — channel ID or #channel-name'),
          scheduled_message_id: z
            .string()
            .min(1)
            .describe('Scheduled message ID (Q…) from list_scheduled_slack_messages'),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Deleting scheduled messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      const channelId = await resolveChannelId(args.channel);
      await userClient.chat.deleteScheduledMessage({
        channel: channelId,
        scheduled_message_id: args.scheduled_message_id,
      });
      return JSON.stringify({
        ok: true,
        channel: channelId,
        scheduled_message_id: args.scheduled_message_id,
        note: 'Scheduled message cancelled — it will not be posted.',
      });
    }),
  );

  // ---------------------------------------------------------------------
  // update_slack_message
  // ---------------------------------------------------------------------
  server.registerTool(
    'update_slack_message',
    {
      description: `Edit a message you posted in Slack.

Get the message timestamp from get_slack_channel_history (use the ts_slack
value). Only your own messages can be edited (workspace admins may edit
others').`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe('Channel — channel ID or #channel-name'),
          ts: z
            .string()
            .min(1)
            .describe('Message timestamp to edit — use the ts_slack value from get_slack_channel_history.'),
          text: z.string().min(1).describe('Replacement message text (supports Slack markdown)'),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Editing messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      const channelId = await resolveChannelId(args.channel);
      const result = await userClient.chat.update({
        channel: channelId,
        ts: args.ts,
        text: await withOwnBotMentionsAsPlainText(args.text),
      });
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        ts_slack: result.ts,
        ts_iso: result.ts ? slackTsToDatetime(result.ts) : undefined,
        note: 'Message edited.',
      });
    }),
  );

  // ---------------------------------------------------------------------
  // delete_slack_message
  // ---------------------------------------------------------------------
  server.registerTool(
    'delete_slack_message',
    {
      description: `Permanently delete a message you posted in Slack.

Get the message timestamp from get_slack_channel_history (use the ts_slack
value). This cannot be undone. Only your own messages can be deleted
(workspace admins may delete others').`,
      inputSchema: z
        .object({
          channel: z.string().min(1).describe('Channel — channel ID or #channel-name'),
          ts: z
            .string()
            .min(1)
            .describe('Message timestamp to delete — use the ts_slack value from get_slack_channel_history.'),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const userClient = await getSlackUserClient();
      if (!userClient) {
        return errorJson({
          error: 'Deleting messages requires user authorization.',
          action_required:
            'Reconnect Slack via authenticate_slack_workspace to grant chat:write.',
          next_step: 'authenticate_slack_workspace',
        });
      }
      const channelId = await resolveChannelId(args.channel);
      const result = await userClient.chat.delete({
        channel: channelId,
        ts: args.ts,
      });
      return JSON.stringify({
        ok: true,
        channel: result.channel,
        ts_slack: result.ts,
        note: 'Message permanently deleted.',
      });
    }),
  );
}
