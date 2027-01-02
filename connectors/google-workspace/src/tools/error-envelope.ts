import { isGoogleRecoveryExhausted, mayHaveWritten } from '../utils/google-retry.js';
import {
  AttachmentRefusedError,
  GENERIC_NEXT_STEP,
  CHECK_BEFORE_RETRY,
  checkFirstThen,
  failureSummary,
  formatGoogleFailure,
  envelopeErrorDetail,
  hasErrorDetails,
} from '../utils/apiError.js';
import { isGoogleAuthFailure } from '../modules/accounts/unauthorized.js';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AccountError } from '../modules/accounts/types.js';
import { InvalidArgumentsError } from './input-schemas.js';
import { CalendarError } from '../modules/calendar/types.js';
import { filesLeftInDrive } from '../utils/google-retry.js';

/** The thrown error's own text (which may quote Google), with a domain error's details. */
function errorDetailText(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const parts = [message];
  if (hasErrorDetails(error) && error.details) parts.push(error.details);
  if (error instanceof McpError) {
    const details = (error.data as { details?: unknown } | undefined)?.details;
    if (typeof details === 'string' && details) parts.push(details);
  }
  return parts.filter(Boolean).join(': ');
}

function errorDetailField(text: string): { error_detail?: string } {
  return text ? { error_detail: envelopeErrorDetail(text) } : {};
}

const ACCOUNT_CODES = {
  ACCOUNTS_LOAD_ERROR: true,
  ACCOUNTS_PARSE_ERROR: true,
  ACCOUNTS_READ_ERROR: true,
  ACCOUNTS_SAVE_ERROR: true,
  ACCOUNT_NOT_FOUND: true,
  AUTH_CODE_ERROR: true,
  AUTH_NOT_CONFIGURED: true,
  AUTH_NOT_READY: true,
  CONFIG_PATH_INVALID: true,
  CREDENTIAL_FILE_REFUSED: true,
  DUPLICATE_ACCOUNT: true,
  INVALID_EMAIL: true,
  MODULE_NOT_INITIALIZED: true,
  NO_ACCOUNTS: true,
  SANITIZED_SLUG_COLLISION: true,
  TEMPORARY_AUTH_ERROR: true,
  TOKEN_CORRUPT: true,
  TOKEN_DELETE_ERROR: true,
  TOKEN_LOAD_ERROR: true,
  TOKEN_PERMISSION_DENIED: true,
  TOKEN_REFRESH_ERROR: true,
  TOKEN_RENEWAL_FAILED: true,
  TOKEN_SAVE_ERROR: true,
  TOKEN_SCHEMA_UNSUPPORTED: true,
  VALIDATION_ERROR: true,
} satisfies Record<Exclude<AccountError['code'], 'AUTH_REQUIRED' | 'HOST_ORCHESTRATED_AUTH_REQUIRED'>, true>;

export function formatErrorResponse(error: unknown) {
  // Read the string domain-error `code` from ANY domain error, not just AccountError:
  // CalendarError/GmailError/ContactsError all expose a string `code`, and a
  // `getCalendarClient` auth failure surfaces as `CalendarError('AUTH_REQUIRED')`, not an
  // AccountError. Keying only on `instanceof AccountError` silently dropped those into the
  // generic branch below and skipped the `auth_required` reconnect handoff. McpError's numeric
  // `code` is naturally excluded by the `typeof … === 'string'` guard (its code never matches
  // the string auth codes checked below).
  const rawCode = (error as { code?: unknown } | null)?.code;
  // Only the connector's own errors carry an account code; a Google answer's `code` is copied
  // from its response body and never decides that a server error is a sign-in failure.
  const fromGoogle = typeof error === 'object' && error !== null && ('response' in error || 'config' in error);
  const code = typeof rawCode === 'string' && !fromGoogle ? rawCode : undefined;

  // A failure that may already have written says so first, so the result is checked, not repeated.
  const partlyRan = mayHaveWritten(error);
  const nextStep = (advice: string) => (partlyRan ? checkFirstThen(advice) : advice);
  const summary = (message: string) => failureSummary(message, partlyRan);
  const invalidArguments = error instanceof InvalidArgumentsError
    || (error instanceof McpError && (error.code === ErrorCode.InvalidParams || error.code === ErrorCode.InvalidRequest));

  // Google refused a write because the event changed after it was read: the connector's own
  // text says exactly what was and was not written, so it is given as it is.
  const conflict = calendarConflict(error);
  if (conflict) {
    const resolution = conflict.details ?? GENERIC_NEXT_STEP;
    return {
      error: summary('Calendar event changed.'),
      ok: false,
      code: 'CALENDAR_CONFLICT',
      resolution,
      action_required: conflict.message,
      next_step: resolution
    };
  }

  if (code === 'AUTH_REQUIRED' || code === 'HOST_ORCHESTRATED_AUTH_REQUIRED' || isGoogleAuthFailure(error)) {
    const instruction = partlyRan
      ? `Connect Google Workspace to continue. The user will be redirected to Google's sign-in. ${CHECK_BEFORE_RETRY}`
      : "Connect Google Workspace to continue. The user will be redirected to Google's sign-in.";
    return {
      error: summary(invalidArguments ? 'Invalid tool arguments.' : 'Google Workspace needs sign-in.'),
      ok: false,
      code: invalidArguments ? 'INVALID_ARGUMENTS' : code === 'HOST_ORCHESTRATED_AUTH_REQUIRED' ? code : 'AUTH_REQUIRED',
      resolution: instruction,
      status: 'auth_required',
      user_action: { id: 'google.connect_account' },
      agent_action: { instruction },
      setupToolName: 'authenticate_workspace_account',
      ...(partlyRan ? errorDetailField(errorDetailText(error)) : {})
    };
  }

  if (error instanceof AttachmentRefusedError && !partlyRan) {
    return {
      error: error.reason,
      ok: false,
      code: 'INVALID_ARGUMENTS',
      success: false,
      refused: true,
      nothingChanged: true,
      refusedArguments: ['attachments'],
      resolution: GENERIC_NEXT_STEP,
      action_required: error.message,
      next_step: GENERIC_NEXT_STEP
    };
  }

  // Connector input checks: the connector's own guidance about the caller's input.
  if (error instanceof McpError && invalidArguments) {
    const resolution = nextStep(GENERIC_NEXT_STEP);
    return {
      error: summary('Invalid tool arguments.'),
      ok: false,
      code: 'INVALID_ARGUMENTS',
      resolution,
      action_required: error.message,
      next_step: resolution
    };
  }

  // Account and sign-in problems: the resolution is connector text, the message may quote Google.
  if (error instanceof AccountError) {
    const resolution = nextStep(error.resolution);
    return {
      error: summary(error.code === 'AUTH_NOT_CONFIGURED' ? 'Google Workspace is unconfigured.' : 'Account operation failed.'),
      ok: false,
      code: Object.hasOwn(ACCOUNT_CODES, error.code) ? error.code : 'REQUEST_FAILED',
      resolution,
      action_required: `Google Workspace account problem. ${partlyRan ? CHECK_BEFORE_RETRY : error.resolution}`,
      next_step: resolution,
      ...errorDetailField(error.message)
    };
  }

  const { standard, action_required } = formatGoogleFailure(error, 'Google Workspace', partlyRan);
  return {
    ...standard,
    action_required,
    ...(invalidArguments ? { error: summary('Invalid tool arguments.'), code: 'INVALID_ARGUMENTS' } : {}),
    next_step: standard.resolution,
    ...errorDetailField(errorDetailText(error))
  };
}

export async function withErrorHandling(operation: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    const formatted: ReturnType<typeof formatErrorResponse> & { action_required?: string } = formatErrorResponse(error);
    // Files a failed Calendar write uploaded are named whatever the failure was; they stay in Drive.
    const leftInDrive = filesLeftInDrive(error);
    const response = {
      ...formatted,
      ...(leftInDrive ? { action_required: [formatted.action_required, leftInDrive].filter(Boolean).join(' ') } : {}),
      ...(isGoogleRecoveryExhausted(error) ? { recoveryExhausted: true } : {}),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(response, null, 2) }],
      isError: true,
      _meta: {}
    };
  }
}

/** The connector's own "the event changed while it was being edited" refusal, wrapped or not. */
function calendarConflict(error: unknown): CalendarError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth += 1) {
    if (current instanceof CalendarError && current.code === 'CONFLICT') return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
