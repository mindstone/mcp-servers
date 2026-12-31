/**
 * Slack helper utilities — user/channel resolution, user-id cache, send
 * target resolution. Extracted from the original index.ts so each tool
 * file is small and testable.
 */

import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { getSlackReaderClient, getSlackUserClient, getTokenProvider, runSlackRead } from './client.js';
import { ConnectorError, type DmRecipient } from './types.js';
import {
  AUTH_REQUIRED_CODES,
  errorJson,
  isMissingScopeError,
  isRateLimitError,
  isTokenExpiredError,
  rateLimitRetryAfterSeconds,
  rateLimitResolution,
  isHeldRefusal,
  sanitizeErrorMessage,
} from './utils.js';
import { wrapUntrusted } from './untrusted-content.js';

/** Shape of a projected Slack file attachment surfaced in tool responses. */
export interface SlackFileProjection {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
}

/**
 * Project a Slack message's `files[]` into the `{id, name, mimetype, size}`
 * shape surfaced by the read tools. The file `name` is attacker-controlled,
 * so it is routed through `wrapUntrusted` (AGENTS.md invariant #6) — this is
 * the single chokepoint shared by every tool that emits attachments, so the
 * envelope cannot be forgotten on one call site.
 *
 * Returns `undefined` when there are no files (matching the historical
 * `... || undefined` behaviour in get_slack_channel_history, so an empty
 * `files: []` collapses to `undefined`).
 */
export function mapSlackFiles(msg: {
  files?: Array<{ id?: string; name?: string; mimetype?: string; size?: number }>;
}): SlackFileProjection[] | undefined {
  return (
    msg.files?.map((f) => ({
      id: f.id,
      name: wrapUntrusted(f.name, 'slack:file-name'),
      mimetype: f.mimetype,
      size: f.size,
    })) || undefined
  );
}

/**
 * Envelope source for text a Slack user writes into their own profile
 * (display name, real name, title, status text, phone). Handles, ids, emails
 * and emoji codes stay raw: the model passes them back to tools.
 */
export const SLACK_USER_PROFILE_SOURCE = 'slack:user-profile';
export const SLACK_USER_ID = z.string().regex(/^[UW][A-Z0-9]+$/);
const liveUserAuth = z.object({ ok: z.literal(true), user_id: SLACK_USER_ID, bot_id: z.undefined() });

interface CachedUser {
  name: string;
  displayName: string;
}

const userCache = new Map<string, CachedUser>();
const userLookupInFlight = new Map<string, Promise<UserNamesNote>>();

/**
 * Resolve the authenticated Slack user ID from the persisted token metadata,
 * falling back to a user-token `auth.test` for older token files written before
 * the host captured `authedUserId`.
 *
 * The recovery result is intentionally NOT cached at module scope: caching it
 * would go stale if the workspace re-authenticates as a different identity while
 * the (legacy) token file still lacks `authedUserId`. The persisted path is the
 * common case and already short-circuits before this network call; the recovery
 * path is a rare, cold path where re-querying `auth.test` is cheap and always
 * reflects the current user token.
 * A caller verifying a send supplies the exact client it will use to post.
 */
export async function resolveAuthedUserId(verifiedClient?: WebClient): Promise<string | undefined> {
  if (!verifiedClient) {
    const persisted = await getTokenProvider()?.getAuthedUserId();
    if (persisted) return persisted;
  }

  try {
    const userClient = verifiedClient ?? await getSlackUserClient();
    if (!userClient) return undefined;
    const authResult = await userClient.auth.test();
    if (verifiedClient) return liveUserAuth.safeParse(authResult).data?.user_id;
    if (authResult.user_id) return authResult.user_id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[slack-mcp] resolveAuthedUserId recovery failed: ${sanitizeErrorMessage(msg)}`);
  }
  return undefined;
}

/**
 * Rewrite mentions of the connector's own bot user (`<@BOT>` or
 * `<@BOT|label>`) as plain `@name` text. Applied to every text sent with the
 * PERSON's token: a host that listens for the person's messages mentioning
 * its bot (a search like `<@BOT> from:<@ME>`) would otherwise be retriggered
 * by its own replies. Bot-token posts need no rewrite, since that search
 * only matches the person's own messages. Other users' mentions are kept.
 */
export function plainTextOwnBotMentions(
  text: string,
  botUserId: string | undefined,
  botName: string | undefined,
): string {
  if (!botUserId) return text;
  const id = botUserId.replace(/[^A-Za-z0-9]/g, '');
  if (!id) return text;
  // The label inside the markup is never used: it is caller text and could
  // carry mention markup of its own. The stored name loses any angle brackets.
  const name = (botName ?? '').replace(/[<>]/g, '') || 'app';
  // Every `<@ID` is rewritten, closed or not, so no bot markup can survive
  // (`<@ID|<@ID>>` included). The label stops at the next `<` or `>`, which
  // keeps the match linear on long runs of unclosed `<@ID|`.
  return text.replace(
    new RegExp(`<@${id}(?![A-Za-z0-9])(?:\\|[^<>]*>|>)?`, 'g'),
    () => `@${name}`,
  );
}

/** {@link plainTextOwnBotMentions} with the bot identity from the workspace record. */
export async function withOwnBotMentionsAsPlainText(text: string): Promise<string>;
export async function withOwnBotMentionsAsPlainText(text: string | undefined): Promise<string | undefined>;
export async function withOwnBotMentionsAsPlainText(text: string, requireBotIdentity: true): Promise<string | undefined>;
export async function withOwnBotMentionsAsPlainText(
  text: string | undefined,
  requireBotIdentity = false,
): Promise<string | undefined> {
  if (!text) return text;
  const identity = await getTokenProvider()?.getBotIdentity();
  if (requireBotIdentity && text.includes('<@') && !SLACK_USER_ID.safeParse(identity?.botUserId).success) {
    return undefined;
  }
  return plainTextOwnBotMentions(text, identity?.botUserId, identity?.botUsername);
}

/**
 * Fields a read tool adds to its answer when some author or mention names
 * could not be looked up: `user_names_note` says so plainly, and
 * `user_names_retry_after_seconds` carries Slack's Retry-After when known.
 * Empty when every name was resolved (or failed only per user).
 */
export interface UserNamesNote {
  user_names_note?: string;
  user_names_retry_after_seconds?: number;
}

/**
 * True when a `users.info` failure says Slack itself is rate-limiting or
 * failing (HTTP 429, 5xx, timeout, network), rather than answering about
 * this one user (e.g. `user_not_found`). After such a failure, starting
 * more look-ups only adds waiting.
 */
function isUpstreamFailure(error: unknown): boolean {
  if (isRateLimitError(error)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code !== 'slack_webapi_platform_error';
}

function userNamesNote(failure: { error: unknown } | undefined): UserNamesNote {
  if (!failure) return {};
  if (isRateLimitError(failure.error)) {
    const retryAfter = rateLimitRetryAfterSeconds(failure.error);
    return {
      user_names_note:
        'Some user names could not be looked up because Slack was rate-limiting requests; those users are shown by ID only. ' +
        'Do not look the names up again, retry, poll or sleep for them in this request: carry on with what you have.' +
        (retryAfter ? ` Slack refused name look-ups for about ${retryAfter} more seconds.` : ''),
      ...(retryAfter ? { user_names_retry_after_seconds: retryAfter } : {}),
    };
  }
  return {
    user_names_note:
      'Some user names could not be looked up because Slack was failing to answer; those users are shown by ID only.',
  };
}

/**
 * Resolve user IDs into the in-memory cache. Uses parallel `users.info`
 * calls in batches (faster than `users.list` on large workspaces). A failure
 * for one user is non-fatal: that user simply isn't enriched. Once a batch
 * shows Slack rate-limiting or failing, no further batches are started, and
 * the returned note tells the model which happened, so the messages already
 * fetched come back promptly with the unresolved users left as IDs.
 */
export async function resolveUserIdsToCache(userIds: string[]): Promise<UserNamesNote> {
  const uniqueIds = [...new Set(userIds.map((id) => id.toUpperCase()))];
  const inFlightPromises: Promise<UserNamesNote>[] = [];
  const unknownIds: string[] = [];

  for (const id of uniqueIds) {
    if (userCache.has(id)) continue;
    const inflight = userLookupInFlight.get(id);
    if (inflight) {
      if (!inFlightPromises.includes(inflight)) inFlightPromises.push(inflight);
    } else {
      unknownIds.push(id);
    }
  }

  if (unknownIds.length === 0) {
    return firstNote(await Promise.all(inFlightPromises));
  }

  const lookupPromise = (async (): Promise<UserNamesNote> => {
    try {
      // Names are a best-effort extra: a rate limit ends the look-ups at
      // once rather than holding up the messages already fetched.
      const resolved = await runSlackRead(async (client) => {
        const users = new Map<string, CachedUser>();
        let upstreamFailure: { error: unknown } | undefined;
        const CONCURRENCY = 5;
        for (let i = 0; i < unknownIds.length && !upstreamFailure; i += CONCURRENCY) {
          const batch = unknownIds.slice(i, i + CONCURRENCY);
          const outcomes = await Promise.allSettled(
            batch.map(id => client.users.info({ user: id })),
          );
          for (const [index, outcome] of outcomes.entries()) {
            const id = batch[index];
            if (outcome.status === 'rejected') {
              const error: unknown = outcome.reason;
              if (isTokenExpiredError(error) || isMissingScopeError(error)) throw error;
              const message = error instanceof Error ? error.message : String(error);
              console.warn(
                { error: sanitizeErrorMessage(message) },
                '[slack-mcp] User name enrichment unavailable.',
              );
              if (!upstreamFailure && isUpstreamFailure(error)) upstreamFailure = { error };
              continue;
            }
            const result = outcome.value;
            if (result.ok && result.user) {
              const u = result.user;
              users.set(id, {
                name: u.name || id,
                displayName: u.profile?.display_name || u.real_name || u.name || id,
              });
            }
          }
        }
        return { users, upstreamFailure };
      });
      for (const [id, user] of resolved?.users ?? []) userCache.set(id, user);
      return userNamesNote(resolved?.upstreamFailure);
    } catch (error) {
      if (error instanceof ConnectorError && !AUTH_REQUIRED_CODES.includes(error.code)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        { error: sanitizeErrorMessage(message) },
        '[slack-mcp] User name enrichment unavailable.',
      );
      return {};
    }
  })();

  for (const id of unknownIds) {
    userLookupInFlight.set(id, lookupPromise);
  }
  try {
    return firstNote(await Promise.all([lookupPromise, ...inFlightPromises]));
  } finally {
    for (const id of unknownIds) {
      userLookupInFlight.delete(id);
    }
  }
}

function firstNote(notes: UserNamesNote[]): UserNamesNote {
  return notes.find((n) => n.user_names_note) ?? {};
}

/** Extract user IDs from message bodies (author + `<@U…>` mentions). */
export function extractUserIdsFromMessages(
  messages: Array<{ user?: string; text?: string }>,
): string[] {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.user && /^[UW][A-Z0-9]+$/i.test(msg.user)) ids.add(msg.user);
    if (msg.text) {
      const mentions = msg.text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/gi);
      for (const m of mentions) ids.add(m[1]);
    }
  }
  return Array.from(ids);
}

/**
 * Add `user_name` / `user_display_name` fields when known. The display name is
 * authored by the Slack user, so it is enveloped here (AGENTS.md invariant #6);
 * the cache stays raw. `user_name` is the handle and stays raw so it can be
 * passed back to tools.
 */
export function enrichMessageWithUserInfo<T extends { user?: string }>(
  msg: T,
): T & { user_name?: string; user_display_name?: string } {
  const cached = msg.user ? userCache.get(msg.user.toUpperCase()) : undefined;
  return {
    ...msg,
    ...(cached
      ? {
          user_name: cached.name,
          user_display_name: wrapUntrusted(cached.displayName, SLACK_USER_PROFILE_SOURCE),
        }
      : {}),
  };
}

/** Reset the user cache. Test-only. */
export function _resetUserCache(): void {
  userCache.clear();
  userLookupInFlight.clear();
}

/**
 * Resolve a channel input to a Slack channel ID. Accepts:
 *   - Channel ID (e.g., "C1234567890") → returned as-is
 *   - Slack rich format (e.g., "<#C123|name>") → ID extracted
 *   - "#channel-name" → looked up via conversations.list (paginated)
 */
export async function resolveChannelId(channelInput: string): Promise<string> {
  const client = await getSlackReaderClient();
  if (!client) {
    throw new ConnectorError(
      'Slack not connected.',
      'NOT_CONNECTED',
      'Call authenticate_slack_workspace to connect.',
    );
  }

  if (!channelInput.startsWith('#')) {
    const richMatch = channelInput.match(/^<#([A-Z0-9]+)(?:\|[^>]*)?>$/);
    if (richMatch) return richMatch[1];
    return channelInput;
  }

  const channelName = channelInput.slice(1).toLowerCase();
  let cursor: string | undefined;
  let pagesSearched = 0;
  let totalChannelsSearched = 0;

  try {
    do {
      const result = await client.conversations.list({
        limit: 200,
        exclude_archived: true,
        types: 'public_channel,private_channel',
        cursor,
      });
      pagesSearched++;
      totalChannelsSearched += result.channels?.length || 0;
      const match = result.channels?.find((ch) => ch.name?.toLowerCase() === channelName);
      if (match?.id) return match.id;
      cursor = result.response_metadata?.next_cursor || undefined;
    } while (cursor);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errMsg.includes('missing_scope')) {
      throw new ConnectorError(
        `Cannot look up channel by name — missing Slack permission (channels:read scope).`,
        'MISSING_SCOPE',
        `Use channel ID instead (e.g., C1234567890), or reconnect Slack to grant the required scope.`,
      );
    }
    if (isRateLimitError(error)) {
      const retryAfter = rateLimitRetryAfterSeconds(error);
      throw new ConnectorError(
        `Rate limited while searching for channel.`,
        'rate_limited',
        `${rateLimitResolution(retryAfter, isHeldRefusal(error))} A channel ID (e.g. C1234567890) needs no lookup.`,
        retryAfter ? { retry_after_seconds: retryAfter } : undefined,
      );
    }
    throw new ConnectorError(
      `Failed to search for channel '${channelInput}': ${errMsg}`,
      'CHANNEL_LOOKUP_FAILED',
      `Use channel ID directly (e.g., C1234567890) instead of #channel-name.`,
    );
  }

  throw new ConnectorError(
    `Channel '${channelInput}' not found after searching ${totalChannelsSearched} channels across ${pagesSearched} pages.`,
    'CHANNEL_NOT_FOUND',
    `Use list_slack_channels to see available channels and pass the channel ID directly.`,
  );
}

/**
 * Resolve a user input to a Slack user ID. Accepts U/W IDs, `<@U123>` /
 * `<@U123|name>` formats, or `@username` / `username`.
 */
export async function resolveUserId(client: WebClient, input: string): Promise<string> {
  const mentionMatch = input.match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/);
  if (mentionMatch) return mentionMatch[1];
  if (/^[UW][A-Z0-9]+$/.test(input)) return input;

  const searchName = input.replace(/^@/, '').toLowerCase();
  const matches: Array<{ id: string; name: string; matchType: string }> = [];

  for await (const page of client.paginate('users.list', {})) {
    for (const user of (page as {
      members?: Array<{
        id?: string;
        name?: string;
        deleted?: boolean;
        is_bot?: boolean;
        profile?: { display_name?: string; real_name?: string };
      }>;
    }).members || []) {
      if (user.deleted || user.is_bot) continue;
      if (user.name?.toLowerCase() === searchName) {
        matches.push({ id: user.id!, name: user.name, matchType: 'username' });
      } else if (user.profile?.display_name?.toLowerCase() === searchName) {
        matches.push({ id: user.id!, name: user.profile.display_name, matchType: 'display_name' });
      } else if (user.profile?.real_name?.toLowerCase() === searchName) {
        matches.push({ id: user.id!, name: user.profile.real_name, matchType: 'real_name' });
      }
    }
  }

  if (matches.length === 0) {
    throw new ConnectorError(
      `User not found: "${input}".`,
      'USER_NOT_FOUND',
      `Use lookup_user_by_email (preferred — exact match) or list_slack_users to find the user ID.`,
    );
  }
  if (matches.length > 1) {
    const matchList = matches
      .map((m) => {
        const label = m.matchType === 'username' ? m.name : wrapUntrusted(m.name, SLACK_USER_PROFILE_SOURCE);
        return `${label} (${m.matchType})`;
      })
      .join(', ');
    throw new ConnectorError(
      `Ambiguous user: "${input}" matches multiple users: ${matchList}.`,
      'AMBIGUOUS_USER',
      `Use the user ID directly, or lookup_user_by_email for unambiguous resolution.`,
    );
  }
  return matches[0].id;
}

const PERSON_ID_PATTERN = /^[UW][A-Z0-9]+$/;
const PERSON_MENTION_PATTERN = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/;
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function isOnePersonTarget(t: string): boolean {
  return PERSON_ID_PATTERN.test(t) || PERSON_MENTION_PATTERN.test(t) || EMAIL_PATTERN.test(t);
}

/**
 * The people a comma-separated target names (`U1,U2`, `<@U1>, b@x.com`), or
 * undefined when it is not a list of two or more people. Any part that is not
 * a person makes the whole target not a list, so it is never half-read.
 */
export function peopleListTarget(target: string): string[] | undefined {
  if (!target.includes(',')) return undefined;
  const parts = target.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length < 2 || !parts.every(isOnePersonTarget)) return undefined;
  return parts;
}

/**
 * True for a target that names people rather than a channel: a U…/W… user ID,
 * `<@U…>`, an email, or a comma-separated list of those (a group DM).
 */
export function isPersonTarget(target: string): boolean {
  const t = target.trim();
  return isOnePersonTarget(t) || peopleListTarget(t) !== undefined;
}

/** Tool-description text shared by every tool that sends through resolveSendTarget. */
export const DM_SAFETY_GUIDANCE = `DIRECT MESSAGES: name the person, not the DM. Pass their Slack user ID (U…) or
email as channel; their DM is opened with the account that sends, so it cannot
reach anyone else. Find a user ID with lookup_user_by_email. A DM channel ID
(D…) on its own is refused, because it does not say who it is for; if you only
have one, add intended_recipient and it is used only if it is that person's DM.

GROUP DMs: to message several people together in ONE conversation (a Slack
group DM where everyone sees and can reply to everyone), pass all of them as
channel, comma-separated, e.g. "U111,U222,carol@example.com". Do not send
separate DMs when the person wants one shared conversation. Slack allows up
to 8 people besides you; for more, use a channel.`;

export const SEND_TARGET_DESCRIPTION =
  'Where to send — channel ID (e.g., C1234567890), #channel-name (e.g., #general), for a direct message the person\'s user ID (U…) or email, or for one group DM several people\'s user IDs or emails, comma-separated';

export const INTENDED_RECIPIENT_SCHEMA = z
  .string()
  .optional()
  .describe(
    'Only with a DM channel ID (D…): the person (user ID or email) it should belong to. If it is not their DM, nothing is sent.',
  );

/** Where a send goes, or a ready-to-return refusal saying why nothing was sent. */
type SendRefusal = { ok: false; refusal: string };
export type SendTargetResolution =
  | {
      ok: true;
      channelId: string;
      /** The one person a direct message goes to. */
      person?: DmRecipient;
      /** Everyone a group DM goes to, the sender left out. */
      people?: DmRecipient[];
    }
  | SendRefusal;

function slackErrorCode(error: unknown): string | undefined {
  return (error as { data?: { error?: string } })?.data?.error;
}

function personNotFoundRefusal(): SendRefusal {
  return {
    ok: false,
    refusal: errorJson({
      error: 'Nothing was sent — no Slack user matches that person.',
      action_required:
        'Use lookup_user_by_email (exact match) or list_slack_users to find the person, then pass their user ID or email.',
      next_step: 'lookup_user_by_email',
    }),
  };
}

function recipientMismatchRefusal(channel: string): SendRefusal {
  // Deliberately does not say who the DM belongs to: that would disclose a
  // person the caller did not name.
  return {
    ok: false,
    refusal: errorJson({
      error: 'RECIPIENT MISMATCH — nothing was sent.',
      action_required:
        'That DM does not belong to the person in intended_recipient. Pass the person\'s user ID or email as the channel instead of a DM channel ID.',
      next_step: 'lookup_user_by_email',
      channel,
    }),
  };
}

/** Look up who a person target (user ID, mention or email) is. */
async function lookupPerson(
  client: WebClient,
  input: string,
): Promise<{ ok: true; person: DmRecipient } | SendRefusal> {
  const t = input.trim();
  const mention = t.match(PERSON_MENTION_PATTERN);
  const requestedId = mention ? mention[1] : PERSON_ID_PATTERN.test(t) ? t : undefined;
  if (!requestedId && !EMAIL_PATTERN.test(t)) return personNotFoundRefusal();
  try {
    const result = requestedId
      ? await client.users.info({ user: requestedId })
      : await client.users.lookupByEmail({ email: t });
    const u = result.user;
    const userId = requestedId ?? u?.id;
    if (!u || !userId) return personNotFoundRefusal();
    return {
      ok: true,
      person: {
        user_id: userId,
        real_name: u.real_name || u.name || userId,
        display_name: u.profile?.display_name || u.real_name || u.name || userId,
        email: u.profile?.email,
      },
    };
  } catch (error) {
    const code = slackErrorCode(error);
    if (code === 'user_not_found' || code === 'users_not_found') {
      return personNotFoundRefusal();
    }
    throw error;
  }
}

/** The one person a target names, who must be the intended recipient when one is given. Opens nothing. */
export async function lookupNamedPerson(
  client: WebClient,
  target: string,
  intended: string | undefined,
): Promise<{ ok: true; person: DmRecipient } | SendRefusal> {
  const found = await lookupPerson(client, target);
  if (!found.ok || !intended) return found;
  const named = await lookupPerson(client, intended);
  if (!named.ok) return named;
  return named.person.user_id.toUpperCase() === found.person.user_id.toUpperCase()
    ? found
    : recipientMismatchRefusal(target);
}

async function openDmChannel(client: WebClient, userId: string): Promise<string> {
  const result = await client.conversations.open({ users: userId });
  const channelId = result.channel?.id;
  if (!channelId) {
    throw new ConnectorError(
      'Slack did not return a direct message channel for that person.',
      'DM_OPEN_FAILED',
      'Try again, or check the person is still active in this Slack workspace.',
    );
  }
  return channelId;
}

/** Slack's conversations.open takes 1 to 8 users besides the caller. */
const GROUP_DM_MAX_OTHERS = 8;

function tooManyPeopleRefusal(count: number): SendTargetResolution {
  return {
    ok: false,
    refusal: errorJson({
      error: `Nothing was sent — a Slack group DM holds at most ${GROUP_DM_MAX_OTHERS} people besides you, and ${count} were named.`,
      action_required: 'Post in a channel those people are in instead, or split them into smaller group DMs if the person asked for that.',
      next_step: 'list_slack_channels',
    }),
  };
}

/**
 * Look up everyone a list names and return their distinct user IDs, leaving
 * out the sender. Stops at the first person not found.
 */
async function lookupPeople(
  client: WebClient,
  targets: string[],
  selfId: string,
): Promise<{ ok: true; people: DmRecipient[] } | SendRefusal> {
  const people: DmRecipient[] = [];
  const seen = new Set<string>([selfId]);
  for (const target of targets) {
    const found = await lookupPerson(client, target);
    if (!found.ok) return found;
    const id = found.person.user_id.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    people.push(found.person);
  }
  return { ok: true, people };
}

/**
 * A group DM: look up every person named, then open one conversation with all
 * of them using the client that will send, as a single DM is opened. Nothing
 * is opened unless every person is found. The sender, if listed, is left out
 * (Slack adds them anyway), and so are repeats; if only one other person is
 * left it is an ordinary DM. intended_recipient, if given, must name the same
 * people, compared the same way.
 */
async function resolveGroupTarget(
  client: WebClient,
  targets: string[],
  intended: string | undefined,
  verifiedUserId?: string,
): Promise<SendTargetResolution> {
  // More distinct names than Slack could take even with the sender among
  // them: refuse before looking anyone up. A mention counts as its user ID;
  // an email and an ID for one person are only matched after lookup.
  const distinct = new Set(
    targets.map((t) => (t.match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/i)?.[1] ?? t).toLowerCase()),
  ).size;
  if (distinct > GROUP_DM_MAX_OTHERS + 1) return tooManyPeopleRefusal(distinct);

  const authedUserId = verifiedUserId ?? await resolveAuthedUserId();
  if (!authedUserId) {
    return {
      ok: false,
      refusal: errorJson({
        error: 'Could not verify your own Slack user, so the group DM was NOT opened and nothing was sent.',
        action_required:
          'Reconnect Slack via authenticate_slack_workspace so your Slack user identity can be verified before sending DMs.',
        next_step: 'authenticate_slack_workspace',
      }),
    };
  }
  const selfId = authedUserId.toUpperCase();

  const listed = await lookupPeople(client, targets, selfId);
  if (!listed.ok) return listed;
  const { people } = listed;

  if (intended) {
    const named = await lookupPeople(client, peopleListTarget(intended) ?? [intended], selfId);
    if (!named.ok) return named;
    const namedIds = new Set(named.people.map((p) => p.user_id.toUpperCase()));
    const ids = people.map((p) => p.user_id.toUpperCase());
    if (namedIds.size !== ids.length || !ids.every((id) => namedIds.has(id))) {
      return recipientMismatchRefusal(targets.join(','));
    }
  }

  if (people.length === 0) {
    // Only the sender was named: the single-person route, with its self-DM handling.
    return resolveSendTarget(client, authedUserId);
  }
  if (people.length === 1) {
    const [person] = people;
    return { ok: true, channelId: await openDmChannel(client, person.user_id), person };
  }
  if (people.length > GROUP_DM_MAX_OTHERS) return tooManyPeopleRefusal(people.length);

  const result = await client.conversations.open({ users: people.map((p) => p.user_id).join(',') });
  const channelId = result.channel?.id;
  if (!channelId) {
    throw new ConnectorError(
      'Slack did not return a group direct message for those people.',
      'DM_OPEN_FAILED',
      'Try again, or check each person is still active in this Slack workspace.',
    );
  }
  return { ok: true, channelId, people };
}

/**
 * The one place a send target becomes a Slack channel. A direct message is
 * only ever sent to a person the caller named: their DM is opened with the
 * same client that will send, so the channel cannot belong to anyone else.
 *
 *   - Person (user ID, `<@U…>` or email): open their DM.
 *   - Several people, comma-separated: open one group DM with all of them.
 *   - DM channel ID with intended_recipient: accepted only if opening the named
 *     person's DM returns that same channel.
 *   - DM channel ID alone: refused; who is in it is never derived.
 *   - Anything else (C…, G…, #name): resolved as a channel, as before.
 */
export async function resolveSendTarget(
  client: WebClient,
  target: string,
  intendedRecipient?: string,
  verifiedUserId?: string,
): Promise<SendTargetResolution> {
  const t = target.trim();
  const intended = intendedRecipient?.trim() || undefined;

  const list = peopleListTarget(t);
  if (list) return resolveGroupTarget(client, list, intended, verifiedUserId);

  if (isOnePersonTarget(t)) {
    const found = await lookupNamedPerson(client, t, intended);
    if (!found.ok) return found;
    return { ok: true, channelId: await openDmChannel(client, found.person.user_id), person: found.person };
  }

  const channelId = await resolveChannelId(t);
  if (!channelId.startsWith('D')) return { ok: true, channelId };

  if (!intended) {
    return {
      ok: false,
      refusal: errorJson({
        error: 'DM NOT sent — a direct message must name the person it is for.',
        action_required:
          'Pass the person\'s Slack user ID or email as the channel (their DM is opened for you), or keep the DM channel and add intended_recipient. Find a user ID with lookup_user_by_email.',
        next_step: 'lookup_user_by_email',
        channel: channelId,
      }),
    };
  }
  const named = await lookupPerson(client, intended);
  if (!named.ok) return named;
  const theirDm = await openDmChannel(client, named.person.user_id);
  if (theirDm.toUpperCase() !== channelId.toUpperCase()) return recipientMismatchRefusal(channelId);
  return { ok: true, channelId, person: named.person };
}
