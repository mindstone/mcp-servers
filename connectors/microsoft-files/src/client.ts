import {
  createGraphClientWithRetry,
  createLogger,
  type Client,
  type GraphClientWithRetry,
  type TokenProvider,
} from '@mindstone/mcp-server-microsoft-shared';
import { REQUEST_TIMEOUT_MS } from './types.js';
import { abortableSignal, eitherSignal, extractCallerSignal, runWithSignal } from './utils.js';

const log = createLogger('microsoft-files-mcp');

const MS_CONFIG_DIR = process.env.MS_CONFIG_DIR ?? '';
const MS_CLIENT_ID = process.env.MS_CLIENT_ID ?? '';
const MS_ACCOUNT_EMAIL = process.env.MS_ACCOUNT_EMAIL || undefined;

let cached: GraphClientWithRetry | null = null;
let initError: string | null = null;

function ensureInitialized(): GraphClientWithRetry {
  if (cached) return cached;
  if (initError) throw new Error(initError);

  if (!MS_CONFIG_DIR || !MS_CLIENT_ID) {
    initError =
      'Missing required environment variables: MS_CONFIG_DIR, MS_CLIENT_ID. Connect Microsoft 365 via the host application before invoking tools.';
    log.error(initError);
    throw new Error(initError);
  }

  cached = createGraphClientWithRetry({
    configDir: MS_CONFIG_DIR,
    clientId: MS_CLIENT_ID,
    email: MS_ACCOUNT_EMAIL,
  });
  return cached;
}

export function getGraphClient(): Client {
  return ensureInitialized().client;
}

export function getTokenProvider(): TokenProvider {
  return ensureInitialized().tokenProvider;
}

/**
 * Access token for raw `fetch` calls the Graph SDK cannot express (binary
 * content downloads). Called inside `withGraphRetry`'s `fn`, so a 401 retry
 * re-reads the (newly refreshed) token on the second attempt.
 */
export async function getAccessToken(): Promise<string> {
  return ensureInitialized().tokenProvider.getAccessToken(MS_ACCOUNT_EMAIL);
}

/**
 * Invoke a Graph operation with a single retry on HTTP 401: cached token is
 * invalidated and the operation is retried so a transient stale-cache hit
 * doesn't fail the tool call. Mirrors the bundled `microsoft-files` retry
 * semantics in the bundled Microsoft Files connector.
 *
 * The composed `signal` is threaded into both the initial attempt and the
 * post-401 retry so a host cancellation or cohort timeout aborts the in-flight
 * Graph request regardless of which attempt is active.
 */
export async function withGraphRetry<T>(
  fn: (client: Client, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const { client, tokenProvider } = ensureInitialized();
  try {
    return await fn(client, signal);
  } catch (err) {
    const statusCode = (err as { statusCode?: number })?.statusCode;
    if (statusCode === 401) {
      log.warn('Got 401, invalidating cached token and retrying');
      tokenProvider.invalidateCachedToken();
      return fn(client, signal);
    }
    throw err;
  }
}

/**
 * Run a Graph operation under the cohort timeout + caller abort signal.
 *
 * Composes the per-call signal from `extra.signal` (when the MCP host
 * cancelled the request) with `REQUEST_TIMEOUT_MS`, then (a) hands it to the
 * SDK via `GraphRequest.options({ signal })` so the underlying fetch is
 * actually cancelled, and (b) races the SDK promise against the same signal as
 * defence-in-depth in case any middleware path drops the signal. See
 * `runWithSignal` in utils.ts for the race-wrapper rationale.
 */
export async function callGraph<T>(
  extra: unknown,
  fn: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = abortableSignal(extractCallerSignal(extra));
  // A call cancelled before it arrived starts no Graph work.
  signal.throwIfAborted();
  return runWithSignal(withGraphRetry(fn, signal), signal);
}

/**
 * Like callGraph, for an operation made of many requests (a chunked upload).
 * The timeout is a deadline that each request restarts: `nextSignal()` is
 * called as a request starts, and the whole operation fails once
 * `REQUEST_TIMEOUT_MS` passes with no new request. So a long upload of many
 * chunks finishes, while one stalled request ends on time, including time the
 * Graph client spends outside any fetch (its sleep on a 429 Retry-After, a
 * token refresh), which a signal on the fetch alone would not bound.
 */
export async function callGraphPerRequest<T>(
  extra: unknown,
  fn: (client: Client, nextSignal: () => AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const signal = eitherSignal(extractCallerSignal(extra), deadline.signal);
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restartDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      REQUEST_TIMEOUT_MS,
    );
  };
  const nextSignal = () => {
    if (!signal.aborted) restartDeadline();
    return signal;
  };
  restartDeadline();
  try {
    return await runWithSignal(withGraphRetry((client) => fn(client, nextSignal), signal), signal);
  } finally {
    clearTimeout(timer);
  }
}
