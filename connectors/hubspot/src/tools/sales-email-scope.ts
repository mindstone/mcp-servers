/**
 * sales-email-read scope check for the 1:1 email read tools.
 *
 * HubSpot redacts 1:1 sales email bodies (hs_email_body / hs_email_html /
 * hs_email_text) unless the connected app holds the `sales-email-read` scope —
 * and it does so SILENTLY (200 with empty body fields). Silent redaction would
 * violate the connector's no-silent-degradation rule, so the email read tools
 * introspect the token and attach a model-visible `notes` warning:
 *
 * - scope definitively ABSENT  -> the redaction warning;
 * - scope definitively present -> no note;
 * - check INCONCLUSIVE (introspection failed, or the response carried no
 *   scope list) -> an "unverified" warning. An introspection outage must never
 *   degrade to silence.
 *
 * The definitive answer is memoised per access token (via the client's
 * tokenCacheKey), not per process: a reconnect or token rotation re-runs the
 * check, so a stale answer can't suppress the warning for a new credential or
 * preserve it after the scope was granted. An inconclusive check is never
 * memoised — the next call retries.
 *
 * In-flight checks are keyed by the same tokenCacheKey. An unkeyed shared
 * promise would let a concurrent rotation/reconnect await another token's
 * introspection and then cache that verdict under its own key — suppressing
 * the warning for a token that genuinely lacks the scope (or vice versa).
 */
import logger from '../utils/logger.js';
import { parseHubSpotError } from '../utils/error-parser.js';

const SALES_EMAIL_READ_SCOPE = 'sales-email-read';

export const SALES_EMAIL_READ_NOTE =
  'Email bodies are redacted by HubSpot because the connected app does not have the sales-email-read scope. Subjects, senders, and timestamps are complete. For an older connection, reconnect once to request this permission. If still missing, check the signed-in user’s access and account eligibility.';

export const SALES_EMAIL_SCOPE_UNKNOWN_NOTE =
  'Could not verify whether the connected HubSpot app has the sales-email-read scope (token introspection failed or did not report scopes). If email body fields are empty, HubSpot may be redacting them. Retry the scope check before changing the connection.';

interface TokenInfoClient {
  readonly tokenCacheKey: string;
  getTokenInfo(): Promise<{ scopes?: string[] }>;
}

let scopeCache: { tokenCacheKey: string; granted: boolean } | undefined;
const scopeChecksInFlight = new Map<string, Promise<boolean | undefined>>();

/**
 * Returns true/false on a definitive answer, undefined when introspection
 * can't say. The caller decides which warning (if any) to attach.
 */
export async function checkSalesEmailReadScope(
  getClient: () => Promise<TokenInfoClient>,
): Promise<boolean | undefined> {
  const client = await getClient();
  const cacheKey = client.tokenCacheKey;
  if (scopeCache && scopeCache.tokenCacheKey === cacheKey) return scopeCache.granted;

  let inFlight = scopeChecksInFlight.get(cacheKey);
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const info = await client.getTokenInfo();
        if (!Array.isArray(info.scopes)) return undefined; // introspection didn't say — caller warns
        return info.scopes.includes(SALES_EMAIL_READ_SCOPE);
      } catch (error) {
        const parsed = parseHubSpotError(error, { operation: 'sales_email_scope_check' });
        const errorCode = 'status' in parsed ? parsed.status : parsed.errorCode;
        logger.warn({ errorCode }, 'hubspot_sales_email_scope_check_failed');
        return undefined;
      }
    })();
    scopeChecksInFlight.set(cacheKey, inFlight);
  }
  try {
    const result = await inFlight;
    // Only a definitive answer is memoised, keyed by the token it describes.
    if (result !== undefined) scopeCache = { tokenCacheKey: cacheKey, granted: result };
    return result;
  } finally {
    // Clear only the entry we awaited — a concurrent rotation may already
    // have replaced it with a different token's check.
    if (scopeChecksInFlight.get(cacheKey) === inFlight) {
      scopeChecksInFlight.delete(cacheKey);
    }
  }
}

/**
 * Attach the model-visible scope note: redaction warning when the scope is
 * definitively absent, unverified warning when the check couldn't say, no
 * note when it is present. Appends to any `notes` the caller already set
 * (e.g. partial-failure reporting) rather than replacing them.
 */
export async function attachSalesEmailScopeNote<T extends object>(
  result: T,
  getClient: () => Promise<TokenInfoClient>,
): Promise<T & { notes?: string[] }> {
  const granted = await checkSalesEmailReadScope(getClient);
  if (granted === true) return result;
  const existing = (result as { notes?: unknown }).notes;
  const priorNotes = Array.isArray(existing) ? existing.filter((n): n is string => typeof n === 'string') : [];
  return { ...result, notes: [...priorNotes, granted === false ? SALES_EMAIL_READ_NOTE : SALES_EMAIL_SCOPE_UNKNOWN_NOTE] };
}

export function __resetSalesEmailScopeCacheForTests(): void {
  scopeCache = undefined;
  scopeChecksInFlight.clear();
}
