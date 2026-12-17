/**
 * Slack's rate limits, answered at once rather than waited out.
 *
 * Slack counts Web API limits per method, per workspace, per app, and asks
 * callers to wait the Retry-After seconds "before retrying the same request
 * or continuing to use that method for this workspace". One connector
 * process serves one workspace, so a hold is kept per method for the whole
 * process: bot and user tokens share it, as Slack does.
 *
 * Nothing waits here. A call to a held method is refused without a Slack
 * request, with the same rate-limit error Slack's client throws and the
 * seconds left, so the AI can carry on with other work instead of pausing.
 */

const heldUntil = new Map<string, number>();

/** Holds `method` for the seconds Slack asked us to wait. A longer hold already set is kept. */
export function holdMethod(method: string, retryAfterSeconds: number): void {
  const until = Date.now() + retryAfterSeconds * 1000;
  if (until > (heldUntil.get(method) ?? 0)) heldUntil.set(method, until);
}

/** Throws Slack's rate-limit error, with the whole seconds left, while `method` is held. */
export function refuseIfHeld(method: string): void {
  const until = heldUntil.get(method);
  if (until === undefined) return;
  const remaining = until - Date.now();
  if (remaining <= 0) {
    heldUntil.delete(method);
    return;
  }
  throw heldError(Math.ceil(remaining / 1000));
}

function heldError(retryAfterSeconds: number): Error {
  return Object.assign(
    new Error(`A rate-limit has been reached, you may retry this request in ${retryAfterSeconds} seconds`),
    // ErrorCode.RateLimitedError's value, written out so this file needs nothing from @slack/web-api.
    // heldByConnector: no Slack request was made, so the answer can say it was already refused.
    { code: 'slack_webapi_rate_limited_error', retryAfter: retryAfterSeconds, heldByConnector: true },
  );
}
