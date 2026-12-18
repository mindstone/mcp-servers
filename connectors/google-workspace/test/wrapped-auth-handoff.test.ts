import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeApiError, isPassthroughGoogleError, isServerFormattedError, toMcpError, withCause } from '../src/utils/apiError.js';
import { GSuiteServer } from '../src/tools/server.js';
import { AccountManager } from '../src/modules/accounts/manager.js';
import { AccountError } from '../src/modules/accounts/types.js';
import * as accounts from '../src/modules/accounts/index.js';
import { isGoogleAuthFailure } from '../src/modules/accounts/unauthorized.js';
import * as drive from '../src/modules/drive/index.js';
import { DriveService } from '../src/modules/drive/service.js';
import { GoogleServiceError } from '../src/services/base/BaseGoogleService.js';
import { handleListDriveFiles } from '../src/tools/drive-handlers.js';
import { GmailError } from '../src/modules/gmail/types.js';
import { filesLeftInDrive, markMayHaveWritten, mayHaveWritten, noteFilesLeftInDrive } from '../src/utils/google-retry.js';

/**
 * A Google refusal raised inside a service call is wrapped twice
 * (`GmailError(FETCH_ERROR, cause)` then `McpError(-32603, cause)`) before it
 * reaches the account wrapper and the server's error formatter. Both read only
 * the outer error, so the sign-in hand-off (`status: 'auth_required'`) was lost:
 * no sign-in card, Settings kept saying connected, and the AI improvised a question.
 */

const formatErrorResponse = (error: unknown): Record<string, unknown> =>
  (new GSuiteServer() as unknown as {
    formatErrorResponse(error: unknown): Record<string, unknown>;
  }).formatErrorResponse(error);

const AUTH_REQUIRED_HANDOFF = {
  status: 'auth_required',
  user_action: { id: 'google.connect_account' },
  setupToolName: 'authenticate_workspace_account',
};

function googleUnauthorized(): Error {
  return Object.assign(new Error('Invalid Credentials'), {
    response: { status: 401, data: { error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } } },
  });
}

function googleInvalidGrant(): Error {
  // What google-auth-library throws when its own in-request refresh is refused.
  return Object.assign(new Error('invalid_grant'), {
    response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
  });
}

function wrapLikeGmailSearch(raw: Error): Error {
  const serviceError = new GmailError('Failed to get emails', 'FETCH_ERROR', `Error: ${describeApiError(raw)}`, raw);
  return toMcpError(serviceError, 'Failed to search emails');
}

function managerWith(autoRenewToken: ReturnType<typeof vi.fn>): AccountManager {
  const manager = new AccountManager({ accountsPath: '/nonexistent/accounts.json' });
  (manager as unknown as { tokenManager: unknown }).tokenManager = { autoRenewToken };
  return manager;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Exercise the real service wrapper, including its non-Error transport-error path.
class ErrorWrappingDriveService extends DriveService {
  wrapFailure(error: unknown): Error {
    return this.handleError(error, 'Failed to list files');
  }
}

describe('wrapped Google refusals keep the sign-in hand-off', () => {
  it('formats a 401 wrapped by the Gmail service and handler as auth_required', () => {
    expect(formatErrorResponse(wrapLikeGmailSearch(googleUnauthorized()))).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it('does not turn a wrapped non-auth refusal (403) into a sign-in hand-off', () => {
    const forbidden = Object.assign(new Error('Insufficient Permission'), { response: { status: 403 } });
    expect(formatErrorResponse(wrapLikeGmailSearch(forbidden)).status).not.toBe('auth_required');
  });

  it('retries renewal once for a wrapped 401 and hands off when Google refuses the saved sign-in', async () => {
    const autoRenewToken = vi.fn()
      .mockResolvedValueOnce({ success: true, status: 'VALID' })
      .mockResolvedValueOnce({ success: false, status: 'AUTH_REQUIRED', reason: 'Refresh token is invalid or revoked', canRetry: false });
    const manager = managerWith(autoRenewToken);
    const raw = googleUnauthorized();

    const failure = await manager.withTokenRenewal('jane@example.com', async () => {
      throw new GmailError('Failed to get emails', 'FETCH_ERROR', 'Invalid Credentials', raw);
    }).catch((error: unknown) => error);

    expect(autoRenewToken).toHaveBeenCalledTimes(2);
    expect(failure).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(formatErrorResponse(toMcpError(failure, 'Failed to search emails'))).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it('treats an in-request invalid_grant as a sign-in failure, not a generic 400', async () => {
    const autoRenewToken = vi.fn()
      .mockResolvedValueOnce({ success: true, status: 'VALID' })
      .mockResolvedValueOnce({ success: false, status: 'AUTH_REQUIRED', reason: 'Refresh token is invalid or revoked', canRetry: false });
    const manager = managerWith(autoRenewToken);
    const raw = googleInvalidGrant();

    const failure = await manager.withTokenRenewal('jane@example.com', async () => {
      throw new GmailError('Failed to get emails', 'FETCH_ERROR', 'invalid_grant', raw);
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(formatErrorResponse(toMcpError(failure, 'Failed to search emails'))).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it('formats an in-request invalid_grant that never passed the account wrapper as auth_required', () => {
    expect(formatErrorResponse(wrapLikeGmailSearch(googleInvalidGrant()))).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it.each([
    ['401', googleUnauthorized],
    ['invalid_grant', googleInvalidGrant],
  ])('keeps a handleError-wrapped %s through the real Drive handler and renewal wrapper', async (_name, makeError) => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    const autoRenewToken = vi.fn()
      .mockResolvedValueOnce({ success: true, status: 'VALID' })
      .mockResolvedValueOnce({ success: false, status: 'AUTH_REQUIRED', canRetry: false });
    vi.spyOn(accounts, 'getAccountManager').mockReturnValue(managerWith(autoRenewToken));
    vi.spyOn(accounts, 'resolveEmail').mockResolvedValue('jane@example.com');
    const service = new ErrorWrappingDriveService();
    const raw = makeError();
    const transportError = { ...raw, message: raw.message };
    const wrapped = service.wrapFailure(transportError);
    expect(wrapped).toBeInstanceOf(GoogleServiceError);
    expect(wrapped.cause).toBe(transportError);
    const listFiles = vi.spyOn(service, 'listFiles').mockRejectedValue(wrapped);
    vi.spyOn(drive, 'getDriveService').mockResolvedValue(service);

    const failure = await handleListDriveFiles({ email: 'jane@example.com' }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AccountError);
    expect(failure).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(autoRenewToken).toHaveBeenCalledTimes(2);
    expect(formatErrorResponse(failure)).toMatchObject(AUTH_REQUIRED_HANDOFF);
    // Even without the account wrapper, the service wrapper retains the hand-off.
    expect(formatErrorResponse(wrapped)).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it('keeps a handleError-wrapped permission-revocation 403 as an ordinary Drive error result', async () => {
    const autoRenewToken = vi.fn().mockResolvedValue({ success: true, status: 'VALID' });
    vi.spyOn(accounts, 'getAccountManager').mockReturnValue(managerWith(autoRenewToken));
    vi.spyOn(accounts, 'resolveEmail').mockResolvedValue('jane@example.com');
    const service = new ErrorWrappingDriveService();
    const wrapped = service.wrapFailure({
      message: "The user's access to this file has been revoked",
      response: { status: 403 },
    });
    vi.spyOn(service, 'listFiles').mockRejectedValue(wrapped);
    vi.spyOn(drive, 'getDriveService').mockResolvedValue(service);

    expect(await handleListDriveFiles({ email: 'jane@example.com' })).toMatchObject({
      ok: false,
      action_required: expect.stringContaining('(status 403)'),
    });
    expect(autoRenewToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['revoked file access', { response: { status: 403 }, message: "The user's access to this file has been revoked" }],
    ['missing file token prose', { response: { status: 403 }, message: 'File token not found' }],
    ['quota', { response: { status: 429 }, message: 'Quota exceeded per minute' }],
    ['network', { code: 'ECONNRESET', message: 'Connection reset' }],
  ])('does not classify a %s error as auth at any boundary', (_name, raw) => {
    for (const error of [raw, wrapLikeGmailSearch(Object.assign(new Error(raw.message), raw))]) {
      expect(isGoogleAuthFailure(error)).toBe(false);
      expect(isServerFormattedError(error)).toBe(false);
      expect(formatErrorResponse(error)).toMatchObject({ ok: false });
      expect(formatErrorResponse(error).status).not.toBe('auth_required');
    }
  });

  it.each([
    { code: 401 }, { code: '401' }, { status: 401 }, { status: '401' },
    { response: { status: 401 } }, { response: { status: '401' } },
    { response: { statusCode: 401 } }, { response: { statusCode: '401' } },
    { response: { data: { error: 'unauthorized' } } }, { errors: [{ reason: 'authError' }] },
    { error: 'invalid_grant' }, { response: { data: { error: 'invalid_grant' } } },
    { message: 'Google refused: invalid_grant' },
  ])('recognizes the supported auth evidence through causes: %j', raw => {
    const wrapped = new Error('Handler failed', { cause: new Error('Service failed', { cause: raw }) });
    expect(isGoogleAuthFailure(wrapped)).toBe(true);
    expect(isServerFormattedError(wrapped)).toBe(true);
    expect(isPassthroughGoogleError(wrapped)).toBe(true);
    expect(formatErrorResponse(wrapped)).toMatchObject(AUTH_REQUIRED_HANDOFF);
  });

  it('stops at eight levels and handles cycles and non-object values', () => {
    const wrap = (cause: unknown) => ({ cause });
    const atLevelEight = Array.from({ length: 7 }).reduce<unknown>(wrap, { status: 401 });
    expect(isGoogleAuthFailure(atLevelEight)).toBe(true);
    expect(isGoogleAuthFailure(wrap(atLevelEight))).toBe(false);
    const cycle: { cause?: unknown; status?: number } = {};
    cycle.cause = cycle;
    expect(isGoogleAuthFailure(cycle)).toBe(false);
    cycle.status = 401;
    expect(isGoogleAuthFailure(cycle)).toBe(true);
    for (const error of [undefined, null, 401, 'invalid_grant']) expect(isGoogleAuthFailure(error)).toBe(false);
  });

  it.each([403, 404, 429, 500])('preserves HTTP %s guidance through an McpError cause', status => {
    const wrapped = wrapLikeGmailSearch(Object.assign(new Error('Google refused request'), { response: { status } }));
    const response = formatErrorResponse(wrapped);
    expect(response).toMatchObject({ ok: false, action_required: expect.stringContaining(`(status ${status})`) });
    if (status === 403) expect(response.next_step).toContain('owner for access');
    if (status === 404) expect(response.next_step).toContain('link or ID');
    if (status === 429) expect(response.next_step).toContain('Back off before retrying');
    if (status === 500) expect(response.next_step).toContain('Wait a moment');
  });

  it('retries the operation once after a successful final renewal', async () => {
    const autoRenewToken = vi.fn().mockResolvedValue({ success: true, status: 'VALID' });
    const operation = vi.fn().mockRejectedValueOnce(wrapLikeGmailSearch(googleUnauthorized())).mockResolvedValue('files');
    expect(await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation)).toBe('files');
    expect(operation).toHaveBeenCalledTimes(2);
    expect(autoRenewToken).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['is refreshed', () => Promise.resolve({ success: true, status: 'REFRESHED' })],
    ['itself fails', () => Promise.reject(new AccountError('Token refresh failed', 'TEMPORARY_AUTH_ERROR', 'Please try again later'))],
  ])('keeps the note of files left in Drive when the sign-in %s after a failure that may have written', async (_kind, finalRenewal) => {
    const autoRenewToken = vi.fn().mockResolvedValueOnce({ success: true, status: 'VALID' }).mockImplementationOnce(finalRenewal);
    const refusal = markMayHaveWritten(wrapLikeGmailSearch(googleUnauthorized()));
    noteFilesLeftInDrive(refusal, 'Files were already uploaded to Drive and are not attached; their driveFileId values: file-up-1.');
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', () => Promise.reject(refusal)).catch((error: unknown) => error);
    expect(mayHaveWritten(failure)).toBe(true);
    expect(filesLeftInDrive(failure)).toContain('file-up-1');
  });

  it.each([
    ['401', googleUnauthorized],
    ['invalid_grant', googleInvalidGrant],
  ])('reports, never replays, a %s refusal that may already have written once the token is refreshed', async (_kind, refusal) => {
    const autoRenewToken = vi.fn()
      .mockResolvedValueOnce({ success: true, status: 'VALID' })
      .mockResolvedValueOnce({ success: true, status: 'REFRESHED' });
    const operation = vi.fn().mockRejectedValue(markMayHaveWritten(wrapLikeGmailSearch(refusal())));
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation).catch((error: unknown) => error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(mayHaveWritten(failure)).toBe(true);
    // The refreshed sign-in works, so the AI is told to check the result, not to sign in again.
    expect(isGoogleAuthFailure(failure)).toBe(false);
    const response = formatErrorResponse(failure);
    expect(response).toMatchObject({ ok: false });
    expect(response).not.toHaveProperty('status');
    expect(String((failure as Error).message)).toContain('check the result before trying again');
  });

  it.each([
    ['the saved token has not expired', { success: true, status: 'VALID' }],
    ['the saved sign-in is refused', { success: false, status: 'AUTH_REQUIRED', canRetry: false }],
  ])('hands off a may-have-written refusal, saying what happened, when %s', async (_case, finalRenewal) => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    const autoRenewToken = vi.fn().mockResolvedValueOnce({ success: true, status: 'VALID' }).mockResolvedValueOnce(finalRenewal);
    const operation = vi.fn().mockRejectedValue(markMayHaveWritten(wrapLikeGmailSearch(googleUnauthorized())));
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation).catch((error: unknown) => error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ code: 'AUTH_REQUIRED' });
    const response = formatErrorResponse(failure);
    expect(response).toMatchObject(AUTH_REQUIRED_HANDOFF);
    // The check is in the connector's own instruction, not in Google's untrusted detail.
    expect(String((response.agent_action as { instruction?: string }).instruction)).toContain('may already have partly run: check the result first');
  });

  it('keeps what happened when a may-have-written refusal meets a temporary refresh failure', async () => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    const autoRenewToken = vi.fn()
      .mockResolvedValueOnce({ success: true, status: 'VALID' })
      .mockResolvedValueOnce({ success: false, status: 'REFRESH_FAILED', canRetry: true });
    const operation = vi.fn().mockRejectedValue(markMayHaveWritten(wrapLikeGmailSearch(googleUnauthorized())));
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation).catch((error: unknown) => error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ code: 'TEMPORARY_AUTH_ERROR' });
    // A temporary refresh failure is a retry, never a sign-in, even with the refusal kept as its cause.
    expect(isGoogleAuthFailure(failure)).toBe(false);
    const response = formatErrorResponse(failure);
    expect(response).toMatchObject({ ok: false });
    expect(response).not.toHaveProperty('status');
    expect(String(response.error_detail)).toContain('may already have partly run');
  });

  it('keeps what happened in a may-have-written hand-off when refresh is disabled', async () => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '1');
    const autoRenewToken = vi.fn().mockResolvedValue({ success: true, status: 'VALID' });
    const operation = vi.fn().mockRejectedValue(markMayHaveWritten(withCause(new Error('Created document doc-1, but adding its content failed.'), googleInvalidGrant())));
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation).catch((error: unknown) => error);
    expect(operation).toHaveBeenCalledTimes(1);
    const response = formatErrorResponse(failure);
    expect(response).toMatchObject(AUTH_REQUIRED_HANDOFF);
    expect(String(response.error_detail)).toContain('Created document doc-1');
  });

  it.each([
    [{ success: false, status: 'ERROR', canRetry: false }, 'TOKEN_RENEWAL_FAILED'],
    [{ success: false, status: 'REFRESH_FAILED', canRetry: true }, 'TEMPORARY_AUTH_ERROR'],
  ])('preserves the final renewal classification %j', async (finalRenewal, code) => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    const autoRenewToken = vi.fn().mockResolvedValueOnce({ success: true, status: 'VALID' }).mockResolvedValueOnce(finalRenewal);
    const operation = vi.fn().mockRejectedValue(wrapLikeGmailSearch(googleInvalidGrant()));
    const failure = await managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code });
    expect(autoRenewToken).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(formatErrorResponse(failure)).toMatchObject({ ok: false });
  });

  it('hands off a wrapped auth refusal without a final refresh when refresh is disabled', async () => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '1');
    const autoRenewToken = vi.fn().mockResolvedValue({ success: true, status: 'VALID' });
    const operation = vi.fn().mockRejectedValue(wrapLikeGmailSearch(googleUnauthorized()));
    await expect(managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(autoRenewToken).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('rethrows an AccountError unchanged without reinterpreting its cause', async () => {
    const autoRenewToken = vi.fn().mockResolvedValue({ success: true, status: 'VALID' });
    const error = new AccountError('Refresh failed', 'TEMPORARY_AUTH_ERROR', 'Try later', googleUnauthorized());
    await expect(managerWith(autoRenewToken).withTokenRenewal('jane@example.com', async () => { throw error; })).rejects.toBe(error);
    expect(autoRenewToken).toHaveBeenCalledTimes(1);
  });

  it('does not run the operation or reclassify an AccountError from the initial renewal', async () => {
    const error = new AccountError('Credential file refused', 'CREDENTIAL_FILE_REFUSED', 'Check file', googleUnauthorized());
    const autoRenewToken = vi.fn().mockRejectedValue(error);
    const operation = vi.fn();
    await expect(managerWith(autoRenewToken).withTokenRenewal('jane@example.com', operation)).rejects.toBe(error);
    expect(autoRenewToken).toHaveBeenCalledTimes(1);
    expect(operation).not.toHaveBeenCalled();
  });
});
