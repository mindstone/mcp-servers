import { AccountError } from './types.js';

export function isUnauthorizedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const candidate = error as {
    code?: unknown;
    status?: unknown;
    response?: {
      status?: unknown;
      statusCode?: unknown;
      data?: {
        error?: unknown;
      };
    };
    errors?: Array<{ reason?: unknown }>;
  };

  return candidate.code === 401
    || candidate.code === '401'
    || candidate.status === 401
    || candidate.status === '401'
    || candidate.response?.status === 401
    || candidate.response?.status === '401'
    || candidate.response?.statusCode === 401
    || candidate.response?.statusCode === '401'
    || candidate.response?.data?.error === 'unauthorized'
    || candidate.errors?.some((entry) => entry.reason === 'authError') === true;
}

const SIGN_IN_RENEWED = Symbol.for('google-workspace.sign-in-renewed');

/** Marks a report whose refusal has been resolved by a renewal, so it is never read as a refusal again. */
export function markSignInRenewed<T extends object>(target: T): T {
  Object.defineProperty(target, SIGN_IN_RENEWED, { value: true });
  return target;
}

function signInRenewed(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== 'object' || seen.has(current)) return false;
    if ((current as { [key: symbol]: unknown })[SIGN_IN_RENEWED] === true) return true;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A failure that carries, itself or in its causes, Google's HTTP answer with a server error (5xx). */
function hasServerErrorResponse(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== 'object' || seen.has(current)) return false;
    seen.add(current);
    const status = (current as { response?: { status?: unknown } }).response?.status;
    if (typeof status === 'number' && status >= 500) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Operation-time auth failures, including errors wrapped by services and handlers. */
export function isGoogleAuthFailure(error: unknown): boolean {
  if (signInRenewed(error)) return false;
  // A server error is never a sign-in failure, whatever its text says: recovering from it as one
  // would re-run a request Google may already have carried out.
  if (hasServerErrorResponse(error)) return false;
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== 'object' || seen.has(current)) return false;
    seen.add(current);
    // The connector's own account verdict is final: a temporary refresh failure keeps the
    // refusal as its cause for diagnosis, but it is a retry, not a sign-in.
    if (current instanceof AccountError) return current.code === 'AUTH_REQUIRED';
    if (isUnauthorizedError(current)) return true;

    const candidate = current as {
      error?: unknown;
      response?: { data?: { error?: unknown } };
      message?: unknown;
      cause?: unknown;
    };
    if (candidate.error === 'invalid_grant'
      || candidate.response?.data?.error === 'invalid_grant'
      || (typeof candidate.message === 'string' && candidate.message.includes('invalid_grant'))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

export function isRefreshTokenInvalidError(error: unknown): boolean {
  const values: string[] = [];

  if (error instanceof Error) {
    values.push(error.message);
    const cause = error.cause;
    if (cause instanceof Error) {
      values.push(cause.message);
    }
  }

  if (error && typeof error === 'object') {
    const candidate = error as {
      error?: unknown;
      error_description?: unknown;
      response?: {
        data?: {
          error?: unknown;
          error_description?: unknown;
        };
      };
    };
    for (const value of [
      candidate.error,
      candidate.error_description,
      candidate.response?.data?.error,
      candidate.response?.data?.error_description,
    ]) {
      if (typeof value === 'string') {
        values.push(value);
      }
    }
  }

  const combined = values.join(' ').toLowerCase();
  return combined.includes('invalid_grant')
    || combined.includes('revoked')
    || combined.includes('token has been revoked')
    || combined.includes('token not found');
}
