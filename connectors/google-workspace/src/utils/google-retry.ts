// googleapis consumes gaxios's CommonJS types, whose error has a nominal brand.
import type { GaxiosError, RetryConfig } from 'gaxios' with { 'resolution-mode': 'require' };
import { extractHttpStatus, isAuthHandoffError } from './apiError.js';
import { RenewalAttemptError, RenewalRejectedError } from '../connectorRenewalClient.js';
import { AccountError } from '../modules/accounts/types.js';

const TERMINAL_RETRY_DECISION = Symbol.for('google-workspace.terminal-retry-decision');
const MAY_HAVE_WRITTEN = Symbol.for('google-workspace.may-have-written');
const RETRY_METHODS = new Set(['GET', 'HEAD', 'PUT', 'OPTIONS', 'DELETE']);
const EXTENDED_RATE_LIMIT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Google's documented exponential backoff caps at 32–64 seconds. Our 32-second
// caps total 95 seconds over seven retries; jitter in [2/3, 1] guarantees at
// least 63 1/3 seconds of waiting, so one attempt follows a full minute window.
const MAX_RATE_LIMIT_RETRIES = 7;
const MAX_RETRY_AFTER_MS = 64_000;
const MAX_BACKOFF_MS = 32_000;
export const LONG_WINDOW_QUOTA = /\b(?:dailyLimitExceeded|quotaExceeded)\b|per\s+day/i;
/** Google's message for a short-window quota metric (per minute, per second, per 100 seconds). */
const SHORT_WINDOW_QUOTA = /quota exceeded for quota metric[\s\S]*per\s+(minute|second|100\s+seconds)/i;
export const GOOGLE_RATE_LIMIT_NEXT_STEP = 'Google Workspace rate limit reached. Back off before retrying, reduce the request size if possible, then try again.';

/** The error's message and response body, where Google puts structured reasons. */
export function errorText(error: unknown): string {
  const seen = new Set<object>();
  const parts: string[] = [];
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    const candidate = current as { response?: { data?: unknown }; cause?: unknown };
    const message = current instanceof Error ? current.message : '';
    const data = candidate.response?.data;
    parts.push(`${message}\n${typeof data === 'string' ? data : JSON.stringify(data ?? '')}`);
    seen.add(current);
    current = candidate.cause;
  }
  return parts.join('\n');
}

/** Keep Drive's existing daily-quota classification for file-access checks. */
export function rateLimitReason(error: unknown, status: number | undefined): string | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const reason = /\b(?:userRateLimitExceeded|rateLimitExceeded|dailyLimitExceeded)\b/.exec(errorText(error))?.[0];
  return reason ?? (status === 429 ? 'too many requests' : undefined);
}

export function isShortWindowRateLimit(error: unknown): boolean {
  const text = errorText(error);
  const status = extractHttpStatus(error);
  if (LONG_WINDOW_QUOTA.test(text)) return false;
  return status === 429 || (status === 403 && (
    /\b(?:rateLimitExceeded|userRateLimitExceeded|RATE_LIMIT_EXCEEDED)\b/.test(text) ||
    SHORT_WINDOW_QUOTA.test(text)
  ));
}

/** Only this request policy can declare a terminal retry decision. */
export function isGoogleRecoveryExhausted(error: unknown): boolean {
  return hasMark(error, TERMINAL_RETRY_DECISION);
}

function hasMark(error: unknown, mark: symbol): boolean {
  const seen = new Set<object>();
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    if ((error as { [key: symbol]: unknown })[mark] === true) return true;
    seen.add(error);
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether Google may have carried out a request that failed. A request that reached Google is
 * judged by its answer: yes for a server error (5xx), no for a refusal (4xx). With no answer, it
 * is assumed yes unless it failed before it was sent: at the sign-in token step, with one of the
 * connector's own account errors (a token that could not be saved, a sign-in needed), with a
 * renewal the host's coordinator refused or could not complete, or with no credentials to send.
 */
function isTokenEndpoint(url: unknown): boolean {
  if (typeof url !== 'string' && !(url instanceof URL)) return false;
  try {
    return new URL(String(url)).hostname === 'oauth2.googleapis.com';
  } catch {
    return false;
  }
}

export function requestMayHaveRun(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return true;
  if (isTokenEndpoint((error as { config?: { url?: unknown } }).config?.url)) return false;
  // Google's HTTP answer decides, ahead of any code copied from the response body.
  const answer = (error as { response?: { status?: unknown } }).response?.status;
  if (typeof answer === 'number') return answer >= 500;
  if (error instanceof AccountError || isAuthHandoffError(error)) return false;
  const status = extractHttpStatus(error);
  if (status !== undefined) return status >= 500;
  if (error instanceof RenewalRejectedError || error instanceof RenewalAttemptError) return false;
  const ownMessage = (error as { message?: unknown }).message;
  return !(typeof ownMessage === 'string' && ownMessage.startsWith('No access, refresh token, API key or refresh handler callback is set'));
}

/**
 * Marks a failure from an operation that may already have changed the user's data,
 * so a token renewal never re-runs it (the retry would repeat those writes).
 */
export function markMayHaveWritten<T extends object>(target: T): T {
  Object.defineProperty(target, MAY_HAVE_WRITTEN, { value: true });
  return target;
}

export function mayHaveWritten(error: unknown): boolean {
  return hasMark(error, MAY_HAVE_WRITTEN);
}

const FILES_LEFT_IN_DRIVE = Symbol.for('google-workspace.files-left-in-drive');

/** Records, on a failure, the files the call uploaded that are still in Drive, so the reply names them. */
export function noteFilesLeftInDrive(error: object, note: string): void {
  Object.defineProperty(error, FILES_LEFT_IN_DRIVE, { value: note });
}

/** The note on a failure, or on what it wraps (a tool wraps the service's error as its cause). */
export function filesLeftInDrive(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth += 1) {
    const note = (current as { [FILES_LEFT_IN_DRIVE]?: unknown })[FILES_LEFT_IN_DRIVE];
    if (typeof note === 'string') return note;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Marks a failure that replaces `from` as one that may have written, keeping `from`'s note of files left in Drive. */
export function carryWriteMarks<T extends object>(target: T, from: unknown): T {
  markMayHaveWritten(target);
  const note = filesLeftInDrive(from);
  if (note && !filesLeftInDrive(target)) noteFilesLeftInDrive(target, note);
  return target;
}

export function preserveGoogleRetryDecision<T extends object>(target: T, cause: unknown): T {
  if (isGoogleRecoveryExhausted(cause)) Object.defineProperty(target, TERMINAL_RETRY_DECISION, { value: true });
  if (mayHaveWritten(cause)) markMayHaveWritten(target);
  return target;
}

function retryAfterMs(error: GaxiosError): number {
  // gaxios 7 uses Headers; accept plain objects as well for transport adapters.
  const headers = error.response?.headers as Headers | Record<string, unknown> | undefined;
  const value = headers && 'get' in headers && typeof headers.get === 'function'
    ? headers.get('retry-after')
    : (headers as Record<string, unknown> | undefined)?.['retry-after'];
  if (typeof value !== 'string') return 0;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export function createGoogleRetryConfig({
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  random = Math.random,
}: {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
} = {}): RetryConfig {
  return {
    shouldRetry(error) {
      if ((error.config.signal?.aborted && error.code !== 'TimeoutError') || error.code === 'AbortError') return false;
      const method = error.config.method?.toUpperCase() ?? 'GET';
      if (!RETRY_METHODS.has(method)) return false;
      const attempt = error.config.retryConfig?.currentRetryAttempt ?? 0;
      const extractedStatus = extractHttpStatus(error);
      if (EXTENDED_RATE_LIMIT_METHODS.has(method) && (extractedStatus === 403 || extractedStatus === 429) && LONG_WINDOW_QUOTA.test(errorText(error))) return false;
      if (EXTENDED_RATE_LIMIT_METHODS.has(method) && isShortWindowRateLimit(error)) {
        if (attempt >= MAX_RATE_LIMIT_RETRIES || retryAfterMs(error) > MAX_RETRY_AFTER_MS) {
          Object.defineProperty(error, TERMINAL_RETRY_DECISION, { value: true });
          return false;
        }
        return true;
      }
      if (!error.response) return attempt < 2;
      const status = error.response.status;
      return attempt < 3 && ((status >= 100 && status <= 199) || status === 408 ||
        status === 429 || (status >= 500 && status <= 599));
    },
    async retryBackoff(error, gaxiosDelay) {
      const method = error.config.method?.toUpperCase() ?? 'GET';
      if (!EXTENDED_RATE_LIMIT_METHODS.has(method) || !isShortWindowRateLimit(error)) return sleep(gaxiosDelay);
      // gaxios increments currentRetryAttempt BEFORE calling retryBackoff.
      const n = Math.max(0, (error.config.retryConfig?.currentRetryAttempt ?? 1) - 1);
      const cap = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** n);
      await sleep(Math.max(retryAfterMs(error), cap * (2 + random()) / 3));
    },
  };
}
