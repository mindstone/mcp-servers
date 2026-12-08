/**
 * Slack's rate limits, waited out by the connector instead of the caller.
 *
 * Slack counts Web API limits per method, per workspace, per app, and asks
 * callers to wait the Retry-After seconds "before retrying the same request
 * or continuing to use that method for this workspace". One connector
 * process serves one workspace, so a hold is kept per method for the whole
 * process: bot and user tokens share it, as Slack does.
 *
 * A call waits only for a hold Slack itself asked for, and stops waiting when
 * its tool call is cancelled. Best-effort extras (author names) never wait:
 * inside `withoutRateLimitWait` a held method is refused at once.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

interface CallContext {
  signal?: AbortSignal;
  wait: boolean;
}

const MAX_TIMER_MS = 2_147_483_647;
const heldUntil = new Map<string, number>();
const callContext = new AsyncLocalStorage<CallContext>();

/** Runs a tool handler so Slack calls made inside it stop waiting when it is cancelled. */
export function runWithToolCallSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return callContext.run({ signal, wait: true }, fn);
}

/** Runs best-effort Slack calls that should give up on a rate limit rather than wait it out. */
export function withoutRateLimitWait<T>(fn: () => Promise<T>): Promise<T> {
  return callContext.run({ ...callContext.getStore(), wait: false }, fn);
}

/**
 * Slack methods that only read: the connector sends these again after a hold.
 * A write refused with 429 is never sent again by the connector, because an
 * earlier attempt the library retried after a timeout may already have reached
 * Slack; the hold still applies to the AI's next call.
 */
const READ_METHOD = /^(?:assistant\.)?search\.|\.(?:list|history|replies|info|lookupByEmail|test)$/;

/** True when `method` only reads, so sending it again after a hold changes nothing. */
export function isReadMethod(method: string): boolean {
  return READ_METHOD.test(method);
}

/** True when the current Slack call may wait out a rate limit. */
export function mayWaitForRateLimit(): boolean {
  return callContext.getStore()?.wait ?? true;
}

/** Holds `method` for the seconds Slack asked us to wait. A longer hold already set is kept. */
export function holdMethod(method: string, retryAfterSeconds: number): void {
  const until = Date.now() + retryAfterSeconds * 1000;
  if (until > (heldUntil.get(method) ?? 0)) heldUntil.set(method, until);
}

/**
 * Waits until `method` is no longer held. Rejects if the current tool call is
 * cancelled meanwhile; inside `withoutRateLimitWait`, rejects at once with the
 * same rate-limit error Slack's client throws, carrying the seconds left.
 */
export async function waitForMethod(method: string): Promise<void> {
  for (;;) {
    const until = heldUntil.get(method);
    if (until === undefined) return;
    const remaining = until - Date.now();
    if (remaining <= 0) {
      heldUntil.delete(method);
      return;
    }
    if (!mayWaitForRateLimit()) throw heldError(Math.ceil(remaining / 1000));
    // Loop: another call may extend the hold while this one waits, and Node
    // timers cannot sleep longer than MAX_TIMER_MS in one go.
    await sleep(Math.min(remaining, MAX_TIMER_MS), undefined, { signal: callContext.getStore()?.signal });
  }
}

function heldError(retryAfterSeconds: number): Error {
  return Object.assign(
    new Error(`A rate-limit has been reached, you may retry this request in ${retryAfterSeconds} seconds`),
    // ErrorCode.RateLimitedError's value, written out: utils.ts imports this file, and the
    // app's own tests import utils.ts where @slack/web-api is not installed.
    { code: 'slack_webapi_rate_limited_error', retryAfter: retryAfterSeconds },
  );
}
