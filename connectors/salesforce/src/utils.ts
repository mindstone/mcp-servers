import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ConnectorError } from './types.js';
import { wrapUntrusted } from './untrusted-content.js';
import { getFieldSuggestions } from './field-suggestions.js';

type ToolHandler<T, Context> = (args: T, extra: Context) => Promise<CallToolResult>;

/**
 * Salesforce's own ceiling, used as ours: a REST query returns at most 2,000
 * records per batch (and hands back nextRecordsUrl for the rest), and SOSL
 * returns at most 2,000 results. A tool's `limit` goes up to this and no
 * further, because Salesforce would not send more in one response anyway.
 */
export const SALESFORCE_MAX_RECORDS_PER_RESPONSE = 2000;

export const LIMIT_DESCRIPTION = 'Max results 1-2000, the most Salesforce sends at once (default: 50)';

/**
 * Where a query result stands: `done`, plus `nextRecordsUrl` while Salesforce
 * has more records. Passing that URL to salesforce_query as next_records_url
 * fetches the next batch.
 */
export function queryProgress(result: { done: boolean; nextRecordsUrl?: string }): { done: boolean; nextRecordsUrl?: string } {
  return result.nextRecordsUrl ? { done: result.done, nextRecordsUrl: result.nextRecordsUrl } : { done: result.done };
}

/**
 * A reply goes back to the host as one MCP message, and the MCP SDK's stdio
 * transport (in the hosts that relay this connector) drops any message over
 * 10 MiB, losing the whole reply. Kept as our own constant because older SDK
 * versions in our semver range do not export theirs; a test checks they agree.
 */
export const MCP_MESSAGE_MAX_BYTES = 10 * 1024 * 1024;
// The most one outgoing message may take: a little under the limit, since the
// host's reader counts any start of the next message it already holds.
const MAX_MESSAGE_BYTES = MCP_MESSAGE_MAX_BYTES - 32 * 1024;
// The most a reply's text may take, leaving room for the JSON-RPC envelope.
const MAX_REPLY_BYTES = MAX_MESSAGE_BYTES - 32 * 1024;
// The smallest batch Salesforce accepts in Sforce-Query-Options: batchSize.
const SALESFORCE_MIN_BATCH_SIZE = 200;

/** Bytes the reply text takes in its message: it is JSON-escaped again there. */
function replyBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

const REPLY_TOO_LARGE_RESOLUTION =
  'Ask for fewer fields (long text fields such as descriptions are the usual cause) or fewer records with a smaller LIMIT.';

function replyTooLarge(bytes: number, roomBytes = MAX_REPLY_BYTES, resolution = REPLY_TOO_LARGE_RESOLUTION): ConnectorError {
  const count = (n: number) => n.toLocaleString('en-US');
  return new ConnectorError(
    `The reply would take ${count(bytes)} bytes, and one MCP message has room for ${count(roomBytes)}`,
    'REPLY_TOO_LARGE',
    resolution,
  );
}

export interface QueryRequestOptions {
  headers?: Record<string, string>;
}

/**
 * Run a query and render its reply so that it fits in one MCP message.
 *
 * A batch is up to 2,000 records, and 2,000 wide records can pass 10 MiB. When
 * the rendered reply is too big, the same request is made again asking
 * Salesforce for a smaller batch (`Sforce-Query-Options: batchSize`, 200 to
 * 2,000), sized from how far over the reply was. Salesforce then returns
 * nextRecordsUrl for the rest, so every record stays reachable. A smaller
 * batch is used only when it comes with that nextRecordsUrl: some queries
 * (OFFSET, GROUP BY) have no continuation, and there the records left out
 * could not be reached. If 200 records still do not fit, Salesforce does not
 * send a smaller batch, or the smaller batch has no continuation, the caller
 * is told to ask for fewer fields or records.
 */
export async function queryWithinReplyLimit<R extends { records: unknown[]; nextRecordsUrl?: string | null }>(
  run: (options?: QueryRequestOptions) => PromiseLike<R>,
  render: (result: R) => string | Promise<string>,
): Promise<string> {
  let result = await run();
  let text = await render(result);
  for (;;) {
    const bytes = replyBytes(text);
    if (bytes <= MAX_REPLY_BYTES) return text;
    const count = result.records.length;
    if (count <= SALESFORCE_MIN_BATCH_SIZE) throw replyTooLarge(bytes);
    // Aim a tenth under the limit, since records vary in width.
    const batchSize = Math.max(
      SALESFORCE_MIN_BATCH_SIZE,
      Math.min(count - 1, Math.floor(((count * MAX_REPLY_BYTES) / bytes) * 0.9)),
    );
    result = await run({ headers: { 'Sforce-Query-Options': `batchSize=${batchSize}` } });
    // Records left out of a smaller batch are reachable only through its
    // nextRecordsUrl.
    if (result.records.length < count && !result.nextRecordsUrl) throw replyTooLarge(bytes);
    text = await render(result);
    // Salesforce treats batchSize as a hint; if it did not shrink the batch,
    // asking again would not help.
    if (result.records.length >= count) {
      const retriedBytes = replyBytes(text);
      if (retriedBytes > MAX_REPLY_BYTES) throw replyTooLarge(retriedBytes);
    }
  }
}

/**
 * The usual reply of a tool that lists records: the batch, the full count and
 * where the query stands, kept within the message limit as above. Each tool
 * passes its own sanitizeRecords call, so the envelope stays visible where the
 * records are returned.
 */
export function queryRecordsReply(
  run: (options?: QueryRequestOptions) => PromiseLike<{ records: unknown[]; totalSize: number; done: boolean; nextRecordsUrl?: string }>,
  sanitize: (records: unknown[]) => unknown[],
): Promise<string> {
  return queryWithinReplyLimit(run, (result) =>
    JSON.stringify({ ok: true, records: sanitize(result.records), totalSize: result.totalSize, ...queryProgress(result) }),
  );
}

const VENDOR_ERROR_RESOLUTIONS = new Map([
  ['INVALID_FIELD', "Check the field's API name with salesforce_describe_object; the field may not exist or may be hidden from this user."],
  ['INVALID_TYPE', "Find the object's API name with salesforce_list_objects (custom_only=false); it may not exist or may be hidden from this user."],
  ['MALFORMED_QUERY', 'Check the SOQL syntax in the error; dates are written unquoted.'],
]);

function connectorErrorReply(error: ConnectorError): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: error.message,
          code: error.code,
          resolution: error.resolution,
        }),
      },
    ],
    isError: true,
  };
}

/**
 * Every message to the host leaves through the transport's send, so the
 * message limit is checked there, for every reply: the tools' own, their
 * errors (one can quote a large request back) and the argument errors the MCP
 * SDK writes before any tool code runs. A reply over the limit would be
 * dropped on the way, with no error the caller could act on, so it becomes a
 * short one saying what to change.
 */
export function limitReplySize(transport: Transport): Transport {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ('result' in message && Array.isArray((message.result as { content?: unknown }).content)) {
      const bytes = Buffer.byteLength(JSON.stringify(message));
      if (bytes > MAX_MESSAGE_BYTES) {
        const resolution = `${REPLY_TOO_LARGE_RESOLUTION} If the reply was an error, it may quote the arguments back: check them and send fewer or shorter ones.`;
        return send({ ...message, result: connectorErrorReply(replyTooLarge(bytes, MAX_MESSAGE_BYTES, resolution)) }, options);
      }
    }
    return send(message, options);
  };
  return transport;
}

/** Wraps a tool handler with standard error handling. */
export function withErrorHandling<T, Context = unknown>(
  fn: (args: T, extra: Context) => Promise<string>,
): ToolHandler<T, Context> {
  return async (args, extra) => {
    try {
      return { content: [{ type: 'text', text: await fn(args, extra) }] };
    } catch (error) {
      if (error instanceof ConnectorError) return connectorErrorReply(error);
      // Unexpected errors: log the raw detail locally for diagnostics, then
      // decide what the model may see.
      console.error('[Salesforce MCP] Unexpected error while handling tool call:', error);
      // jsforce API errors (HttpApiError shape: string errorCode): the message
      // is authored by the vendor API (validation-rule text, error bodies) and
      // stays actionable for the caller, but it is org-controlled text, so it
      // MUST be enveloped before it reaches model-visible output (invariant #6).
      const vendorCode = (error as { errorCode?: unknown }).errorCode;
      if (error instanceof Error && typeof vendorCode === 'string') {
        const fieldSuggestions = getFieldSuggestions(error);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: wrapUntrusted(error.message, 'salesforce:vendor_errors'),
                code: 'VENDOR_ERROR',
                vendor_code: vendorCode,
                resolution: VENDOR_ERROR_RESOLUTIONS.get(vendorCode),
                ...(fieldSuggestions ? { field_suggestions: fieldSuggestions } : {}),
              }),
            },
          ],
          isError: true,
        };
      }
      // Anything else (runtime failures, network errors, …): return a
      // sanitised message — ad-hoc error text can embed environment details
      // such as tokens or file paths.
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: 'Unexpected internal error while handling the request',
              code: 'INTERNAL_ERROR',
            }),
          },
        ],
        isError: true,
      };
    }
  };
}

/**
 * Escape a SOQL string literal: backslashes and apostrophes get a backslash,
 * in one pass so nothing is escaped twice. LIKE wildcards (%) and (_) remain patterns; use escapeSOQLLike
 * when interpolating a literal substring into a LIKE pattern.
 */
export function escapeSOQL(value: string): string {
  if (!value) return '';
  return value.replace(/[\\']/g, '\\$&');
}

/**
 * Escape a user-supplied search term for interpolation inside a SOSL
 * `FIND {term}` clause. SOSL gives special meaning to a different character
 * set than SOQL — every reserved character is backslash-escaped so the term
 * is always a single literal token and can never break out of the braces or
 * inject operators (AND/OR groupings, wildcards, field scoping).
 */
export function escapeSOSL(term: string): string {
  if (!term) return '';
  // Backslash MUST be escaped first to avoid double-escaping.
  return term.replace(/\\/g, '\\\\').replace(/([?&|!{}[\]()^~*:"'+-])/g, '\\$1');
}

/**
 * Escape a user-supplied substring for interpolation inside a SOQL
 * `LIKE '%...%'` clause. Escape SOQL string delimiters and backslashes, then
 * escape (%) and (_) so caller-supplied wildcards match literally.
 */
export function escapeSOQLLike(value: string): string {
  return value.replace(/[\\'%_]/g, '\\$&');
}

/**
 * Resolve a tool argument that accepts more than one spelling.
 *
 * Callers reach for plausible synonyms of an argument name — `soql` for
 * `query`, `sobject` for `object_name` — and the advertised JSON schema is
 * strict (`additionalProperties: false`), so an undeclared key is rejected
 * before the handler ever runs. Aliases are therefore declared in the schema
 * and collapsed here. List the canonical spelling first: the first defined
 * value wins, so the canonical name beats an alias when both are supplied.
 * An empty string counts as undefined and is skipped, so an empty canonical
 * spelling never silently swallows a non-empty alias value.
 */
export function pickArg<T>(candidates: Record<string, T | undefined>): T | undefined {
  for (const value of Object.values(candidates)) {
    if (value === undefined) continue;
    if (typeof value === 'string' && value === '') continue;
    return value;
  }
  return undefined;
}

/**
 * `pickArg` for an argument that is required but has no single schema-required
 * spelling. Throws a MISSING_ARGUMENT error naming every accepted spelling, so
 * a caller that guessed wrong learns what would have worked.
 */
export function requireArg<T>(candidates: Record<string, T | undefined>): T {
  const value = pickArg(candidates);
  if (value === undefined) {
    const names = Object.keys(candidates);
    throw new ConnectorError(
      `Missing required argument: provide ${names.join(' or ')}`,
      'MISSING_ARGUMENT',
      `Accepted argument names: ${names.join(', ')}`,
    );
  }
  return value;
}

/**
 * Validate that a field name is safe (alphanumeric + underscore only).
 */
export function isValidFieldName(field: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_]*$/.test(field);
}

/**
 * Validate query field names (supports dot-notation for relationship fields).
 */
export function isValidQueryFieldName(field: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$/.test(field);
}

/**
 * Validate that an sObject API name is safe.
 */
export function validateObjectName(name: string): void {
  if (!name || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new ConnectorError(
      `Invalid object name: "${name}"`,
      'INVALID_OBJECT_NAME',
      'Object names must start with a letter and contain only letters, numbers, and underscores (e.g., Account, Invoice__c)',
    );
  }
}

export const SOQL_DATE_LITERAL = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * Format a date string for SOQL (YYYY-MM-DD format required).
 */
export function formatSOQLDate(dateStr: string, paramName: string): string {
  const match = dateStr.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) {
    throw new ConnectorError(
      `Invalid ${paramName}: "${dateStr}"`,
      'INVALID_DATE_FORMAT',
      'Use YYYY-MM-DD format (e.g., "2026-01-09")',
    );
  }
  return match[1];
}

/**
 * Format a date or datetime string as a SOQL datetime literal (UTC).
 * Accepts a plain date ("2026-01-09", treated as midnight UTC) or an ISO 8601
 * datetime ("2026-01-09T14:30:00Z", offsets supported).
 */
export function formatSOQLDateTime(value: string, paramName: string): string {
  const dateOnly = value.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnly) return `${dateOnly[1]}T00:00:00Z`;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?$/.test(value)) {
    throw new ConnectorError(
      `Invalid ${paramName}: "${value}"`,
      'INVALID_DATE_FORMAT',
      'Use ISO 8601 (e.g., "2026-01-09T14:30:00Z") or a plain date ("2026-01-09", treated as midnight UTC)',
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ConnectorError(
      `Invalid ${paramName}: "${value}"`,
      'INVALID_DATE_FORMAT',
      'Use ISO 8601 (e.g., "2026-01-09T14:30:00Z") or a plain date ("2026-01-09", treated as midnight UTC)',
    );
  }
  return parsed.toISOString();
}

/**
 * Validate field names and return validated or default fields.
 */
export function validateFields(
  fields: string[],
  defaultFields: string[],
): string[] {
  if (!fields || fields.length === 0) return defaultFields;
  const invalidFields = fields.filter((f) => !isValidQueryFieldName(f));
  if (invalidFields.length > 0) {
    throw new ConnectorError(
      `Invalid field names: ${invalidFields.join(', ')}`,
      'INVALID_FIELD_NAMES',
      'Use field API names or relationship paths such as Owner.Name; each segment must start with a letter and contain only letters, numbers, and underscores (e.g., Id, Custom_Field__c)',
    );
  }
  return fields;
}

/**
 * Validate and merge custom fields into update data.
 */
export function validateAndMergeCustomFields(
  updateData: Record<string, unknown>,
  fields: Record<string, unknown>,
): void {
  const reservedFields = Object.keys(fields).filter((f) => f === 'Id' || f === 'id');
  if (reservedFields.length > 0) {
    throw new ConnectorError(
      'Cannot override record ID via fields parameter',
      'RESERVED_FIELD_OVERRIDE',
      'Remove "Id" from the fields object — Salesforce manages record IDs automatically',
    );
  }
  const invalidFields = Object.keys(fields).filter((f) => !isValidFieldName(f));
  if (invalidFields.length > 0) {
    throw new ConnectorError(
      `Invalid custom field names: ${invalidFields.join(', ')}`,
      'INVALID_FIELD_NAMES',
      'Field names must start with a letter and contain only letters, numbers, and underscores (e.g., Situation__c, Pain__c)',
    );
  }
  for (const [key, value] of Object.entries(fields)) {
    updateData[key] = value;
  }
}

export const ALLOWED_FILTER_OPERATORS = new Set(['=', '!=', '<', '>', '<=', '>=', 'LIKE']);

/**
 * Vendor error payloads (e.g. `SaveResult.errors`) are org-authored text:
 * validation-rule messages and error bodies are defined in the customer's
 * Salesforce org and can carry arbitrary content. Envelope them before they
 * reach model-visible output (AGENTS.md invariant #6, FOX-3490).
 */
export function formatVendorErrors(errors: unknown): string {
  const detail = typeof errors === 'string' ? errors : JSON.stringify(errors);
  return wrapUntrusted(detail ?? 'Unknown vendor error', 'salesforce:vendor_errors')!;
}

/**
 * 15- or 18-character alphanumeric Salesforce record ID.
 */
export const SALESFORCE_ID_SHAPE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

/**
 * The structural exemption applies ONLY when a `*Id`-keyed value actually has
 * the shape of a Salesforce ID: record IDs are copied verbatim into follow-up
 * tool calls (update, convert, link), so enveloping them would corrupt that
 * flow. An org-authored string under an Id-named key that is not a valid ID
 * is external text and is enveloped like any other. `attributes` is not
 * exempt as a whole either — its nested values (type, url) are sanitized
 * recursively. Everything else reachable inside a Salesforce record (names,
 * emails, descriptions, subjects, …) is authored in the external system and
 * MUST be enveloped (AGENTS.md invariant #6, FOX-3490).
 */
function isStructuralRecordValue(key: string, value: unknown): boolean {
  if (key !== 'Id' && !key.endsWith('Id')) return false;
  return typeof value === 'string' && SALESFORCE_ID_SHAPE.test(value);
}

function wrapRecordValue(value: unknown, source: string): unknown {
  if (typeof value === 'string') return wrapUntrusted(value, source);
  if (Array.isArray(value)) return value.map((item) => wrapRecordValue(item, source));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        isStructuralRecordValue(key, item) ? item : wrapRecordValue(item, source),
      ]),
    );
  }
  return value;
}

/**
 * Envelope every external-text field in a list of Salesforce records before
 * they are returned to the LLM. Only values under `Id`/`*Id` keys that are
 * actually shaped like Salesforce IDs pass through raw, so downstream tool
 * calls can use them as identifiers.
 */
export function sanitizeRecords(records: unknown[], source: string): unknown[] {
  return records.map((record) => wrapRecordValue(record, source));
}

/**
 * Envelope every string inside an arbitrary external-data blob (report
 * results, metadata payloads), leaving only shape-validated Salesforce IDs
 * raw. Use for non-record response shapes where every value is org-authored.
 */
export function sanitizeExternalData<T>(value: T, source: string): T {
  return wrapRecordValue(value, source) as T;
}

export function checkSaveResult(
  result: { success: boolean; errors?: unknown[] } | Array<{ success: boolean; errors?: unknown[] }>,
  errorMessage: string,
): void {
  const res = Array.isArray(result) ? result[0] : result;
  if (!res.success) {
    throw new ConnectorError(errorMessage, 'UPDATE_ERROR', formatVendorErrors(res.errors));
  }
}
