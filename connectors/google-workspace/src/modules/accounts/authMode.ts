import { AccountError } from './types.js';

/**
 * How this server signs in to Google, decided once at start-up.
 *
 * This server has one working mode, `bridge`: the MCP host runs the Google sign-in, writes the
 * account's token file, and passes the OAuth client (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)
 * so the server can refresh it. Without that client the server still starts, in `unconfigured`
 * mode, and every tool that needs Google returns setup instructions instead of the process
 * exiting. There is no localhost sign-in (`standalone_oauth`) and no static-token mode
 * (`manual_token`): Google access tokens last an hour, so a pasted token would not be useful.
 */
export type AuthMode = 'bridge' | 'unconfigured';

export const AUTH_NOT_CONFIGURED_CODE = 'AUTH_NOT_CONFIGURED';

export const AUTH_NOT_CONFIGURED_RESOLUTION =
  'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the environment of this MCP server and restart it. ' +
  'The README (Configuration) lists every variable.';

export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? 'bridge' : 'unconfigured';
}

/** The start-up line that says which mode was picked and why, without printing any value. */
export function authModeBanner(mode: AuthMode, env: NodeJS.ProcessEnv = process.env): string {
  if (mode === 'bridge') {
    return 'Auth mode: bridge (OAuth client from GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET; token files written by the host)';
  }
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].filter((name) => !env[name]);
  return `Auth mode: unconfigured (missing ${missing.join(' and ')}); tools will return setup instructions`;
}

/** What every tool except the account list returns while the server is unconfigured. */
export function notConfiguredError(): AccountError {
  return new AccountError(
    'Google sign-in is not configured for this server',
    AUTH_NOT_CONFIGURED_CODE,
    AUTH_NOT_CONFIGURED_RESOLUTION,
  );
}
