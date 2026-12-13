/**
 * The on-disk shape of a saved sign-in (`<account>.token.json`).
 *
 * Every file this server writes carries `schemaVersion`. A file without one is version 1: the
 * host and older versions of this server wrote them that way, so they still load and are not
 * copied or rewritten just for lacking the field. A version newer than this server knows, or one
 * that is not a positive whole number, is refused with a diagnostic and the file is left
 * untouched, so an older server never overwrites a newer server's sign-in.
 *
 * Changing the shape: raise TOKEN_FILE_SCHEMA_VERSION and add a step to TOKEN_FILE_MIGRATIONS
 * that turns the previous version into the new one. The loader runs the steps in order, keeps a
 * copy of the old file beside it (`<file>.v<old>.bak`) and saves the result
 * (see TokenManager.loadToken).
 */

export const TOKEN_FILE_SCHEMA_VERSION = 1;

export type TokenRecord = Record<string, unknown>;
export type TokenFileMigrations = Readonly<Record<number, (token: TokenRecord) => TokenRecord>>;

/** Steps keyed by the version they upgrade from. Empty while version 1 is the only shape. */
export const TOKEN_FILE_MIGRATIONS: TokenFileMigrations = {};

export class TokenFileError extends Error {
  constructor(
    readonly kind: 'corrupt' | 'unsupported_version',
    message: string,
  ) {
    super(message);
    this.name = 'TokenFileError';
  }
}

export type DecodedTokenFile = { token: TokenRecord; fromVersion: number };

function isRecord(value: unknown): value is TokenRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The token without its version field, as the OAuth client and the renewal coordinator expect it. */
export function withoutSchemaVersion(token: unknown): TokenRecord {
  if (!isRecord(token)) return {};
  const { schemaVersion: _schemaVersion, ...rest } = token;
  return rest;
}

export function decodeTokenFile(
  data: string,
  migrations: TokenFileMigrations = TOKEN_FILE_MIGRATIONS,
  currentVersion: number = TOKEN_FILE_SCHEMA_VERSION,
): DecodedTokenFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new TokenFileError('corrupt', 'The saved sign-in file is not valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new TokenFileError('corrupt', 'The saved sign-in file does not hold a sign-in record');
  }
  const declared = parsed.schemaVersion;
  const fromVersion = declared === undefined ? 1 : declared;
  if (typeof fromVersion !== 'number' || !Number.isInteger(fromVersion) || fromVersion < 1) {
    throw new TokenFileError('corrupt', 'The saved sign-in file has an unreadable schemaVersion');
  }
  if (fromVersion > currentVersion) {
    throw new TokenFileError(
      'unsupported_version',
      `The saved sign-in file is schemaVersion ${fromVersion}; this server reads up to ${currentVersion}`,
    );
  }
  let token = withoutSchemaVersion(parsed);
  for (let version = fromVersion; version < currentVersion; version++) {
    const step = migrations[version];
    if (!step) {
      throw new TokenFileError('unsupported_version', `No migration from schemaVersion ${version}`);
    }
    token = withoutSchemaVersion(step(token));
  }
  return { token, fromVersion };
}

export function encodeTokenFile(token: unknown, currentVersion: number = TOKEN_FILE_SCHEMA_VERSION): string {
  return JSON.stringify({ schemaVersion: currentVersion, ...withoutSchemaVersion(token) }, null, 2);
}
