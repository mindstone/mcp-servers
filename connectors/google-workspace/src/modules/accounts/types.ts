import { OAuth2Client } from 'google-auth-library';

export interface Account {
  email: string;
  category: string;
  description: string;
  auth_status?: {
    valid: boolean;
    status?: TokenStatusType;
    token?: any;  // Internal use only - not exposed to AI
    reason?: string;
    authUrl?: string;
    requiredScopes?: string[];
  };
}

export interface AccountsConfig {
  accounts: Account[];
}

export type TokenStatusType = 
  | 'NO_TOKEN'
  | 'VALID'
  | 'INVALID'
  | 'REFRESHED'
  | 'REFRESH_FAILED'
  | 'EXPIRED'
  | 'ERROR'
  | 'AUTH_REQUIRED';

export interface TokenRenewalResult {
  success: boolean;
  status: TokenStatusType;
  reason?: string;
  token?: any;
  canRetry?: boolean;  // Indicates if a failed refresh can be retried later
}

export interface TokenStatus {
  valid: boolean;
  status: TokenStatusType;
  token?: any;
  reason?: string;
  authUrl?: string;
  requiredScopes?: string[];
  canRetry?: boolean;  // Transient refresh failure that may succeed on retry — not a dead grant.
}

export interface AuthenticationError extends AccountError {
  authUrl: string;
  requiredScopes: string[];
}

export interface AccountModuleConfig {
  accountsPath?: string;
  oauth2Client?: OAuth2Client;
}

type AccountErrorCode =
  | 'ACCOUNTS_LOAD_ERROR' | 'ACCOUNTS_PARSE_ERROR' | 'ACCOUNTS_READ_ERROR' | 'ACCOUNTS_SAVE_ERROR'
  | 'ACCOUNT_NOT_FOUND' | 'AUTH_CODE_ERROR' | 'AUTH_NOT_CONFIGURED' | 'AUTH_NOT_READY' | 'AUTH_REQUIRED'
  | 'CONFIG_PATH_INVALID' | 'CREDENTIAL_FILE_REFUSED' | 'DUPLICATE_ACCOUNT' | 'HOST_ORCHESTRATED_AUTH_REQUIRED'
  | 'INVALID_EMAIL' | 'MODULE_NOT_INITIALIZED' | 'NO_ACCOUNTS' | 'SANITIZED_SLUG_COLLISION' | 'TEMPORARY_AUTH_ERROR'
  | 'TOKEN_CORRUPT' | 'TOKEN_DELETE_ERROR' | 'TOKEN_LOAD_ERROR' | 'TOKEN_PERMISSION_DENIED'
  | 'TOKEN_REFRESH_ERROR' | 'TOKEN_RENEWAL_FAILED' | 'TOKEN_SAVE_ERROR' | 'TOKEN_SCHEMA_UNSUPPORTED'
  | 'VALIDATION_ERROR';

export class AccountError extends Error {
  constructor(
    message: string,
    public code: AccountErrorCode,
    public resolution: string,
    cause?: unknown
  ) {
    // Preserve the underlying error via Error's standard `cause` (Node 16.9+).
    // Without this, callers downstream of refresh/save/load operations only see
    // the hardcoded wrapper message and lose the actual provider error code —
    // see token.ts substring detection of `invalid_grant` etc., which depends
    // on the underlying message reaching this layer.
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AccountError';
  }
}

/**
 * Account errors that carry their own recovery text to the tool result instead of becoming a
 * renewal status: a refused sign-in file, a damaged or unreadable one, one written by a newer
 * version, a renewed sign-in that could not be saved (a full or read-only disk: asking Google
 * again cannot fix it), and a server started without its OAuth client. The account list reports
 * them per account, so one bad file does not fail the whole list.
 */
export const SURFACED_ACCOUNT_ERROR_CODES: ReadonlySet<string> = new Set([
  'CREDENTIAL_FILE_REFUSED',
  'TOKEN_SAVE_ERROR',
  'TOKEN_CORRUPT',
  'TOKEN_PERMISSION_DENIED',
  'TOKEN_SCHEMA_UNSUPPORTED',
  'AUTH_NOT_CONFIGURED',
]);

export function isSurfacedAccountError(error: unknown): error is AccountError {
  return error instanceof AccountError && SURFACED_ACCOUNT_ERROR_CODES.has(error.code);
}
