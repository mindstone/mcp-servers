import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Connection, HttpResponse, Schema } from 'jsforce';
import { HttpApi } from 'jsforce/lib/http-api.js';
import { z } from 'zod';
import { NO_UNDECLARED_KEYS } from '../input-schema-meta.js';
import { withErrorHandling, validateObjectName, validateFields, isValidQueryFieldName, escapeSOQL, escapeSOQLLike, SOQL_DATE_LITERAL, ALLOWED_FILTER_OPERATORS, validateAndMergeCustomFields, checkSaveResult, formatVendorErrors, sanitizeRecords, sanitizeExternalData, requireArg, queryRecordsReply, SALESFORCE_MAX_RECORDS_PER_RESPONSE, SALESFORCE_ID_SHAPE, LIMIT_DESCRIPTION } from '../utils.js';
import { withConnection } from '../client.js';
import { wrapUntrusted } from '../untrusted-content.js';
import { ConnectorError, type SaveResult } from '../types.js';
import { DeleteTransport } from './delete-transport.js';

const FILTER_VALUE_DESCRIPTION = 'Filter value. A date (2026-01-31) or a datetime with a time zone (2026-01-31T09:00:00Z) is sent unquoted: use a date for date fields and a datetime for datetime fields such as CreatedDate. Use null, not "null", to match an empty field with = or !=. To compare a text field with text that looks like a date, use salesforce_query.';

// Strip SQL-style line ("// ...") and block ("/* ... ") comments from a
// SOQL query. SOQL itself does not support either form, so a comment the
// caller pasted would otherwise reach Salesforce as a syntax error, and it
// would hide a trailing LIMIT or `;` from the clause matchers below.
//
// The walker is QUOTE-AWARE: characters inside a SOQL single-quoted string
// literal are preserved verbatim. Generic backslash-escapes (`\'`, `\\`, `\n`,
// etc.) simply consume the next character. Without quote-awareness, a
// query like `WHERE Website = 'https://example.com/path'` would be
// corrupted to `WHERE Website = 'https:` (unterminated literal), since
// the naive global regex would treat the `//` inside the quoted span as
// a line comment.
//
// It also repairs two SQL quoting habits that Salesforce refuses: a doubled
// quote inside a literal (`'O''Brien'`) becomes SOQL's backslash escape
// (`'O\'Brien'`), and a double-quoted string (`"Acme"`), which SOQL lacks,
// becomes a single-quoted one with any apostrophe inside escaped. An empty
// `''` stays as it is.
//
// The walker also reports whether the input ended INSIDE an unterminated
// string literal, which the caller needs to decide whether a trailing `;` is
// a statement terminator or data the user typed.
function stripSoqlComments(query: string): { text: string; endedInLiteral: boolean } {
  let out = '';
  let i = 0;
  let endedInLiteral = false;
  const n = query.length;
  while (i < n) {
    const ch = query[i];

    // Inside a quoted string: copy it as a single-quoted SOQL literal until
    // the matching close-quote, honouring backslash escapes.
    if (ch === "'" || ch === '"') {
      out += "'";
      i++;
      let closed = false;
      while (i < n) {
        const c = query[i];
        if (c === '\\' && i + 1 < n) {
          // Generic backslash escape: keep both characters verbatim.
          out += c + query[i + 1];
          i += 2;
          continue;
        }
        if (c === ch) {
          // Doubled quote (SQL's escape): one escaped quote character.
          if (i + 1 < n && query[i + 1] === ch) {
            out += `\\${ch}`;
            i += 2;
            continue;
          }
          // Closing quote.
          out += "'";
          i++;
          closed = true;
          break;
        }
        // An apostrophe inside a double-quoted string.
        out += c === "'" ? "\\'" : c;
        i++;
      }
      if (!closed) endedInLiteral = true;
      continue;
    }

    // Outside any quoted literal: strip block + line comments.
    if (ch === '/' && i + 1 < n) {
      const next = query[i + 1];
      if (next === '*') {
        // Block comment: consume up to the closing */ (or EOF).
        i += 2;
        while (i < n && !(query[i] === '*' && i + 1 < n && query[i + 1] === '/')) {
          i++;
        }
        if (i < n) i += 2; // skip the closing */
        out += ' ';
        continue;
      }
      if (next === '/') {
        // Line comment: consume up to (but not including) the newline.
        i += 2;
        while (i < n && query[i] !== '\n') i++;
        out += ' ';
        continue;
      }
    }

    out += ch;
    i++;
  }
  return { text: out, endedInLiteral };
}

/** Blank literals and nested subqueries while preserving character positions. */
function queryKeywordView(query: string): string {
  const withoutLiterals = query.replace(/'(?:\\[\s\S]|[^'\\])*'?/g, (literal) => ' '.repeat(literal.length));
  const view = withoutLiterals.split('');
  let subqueryDepth = 0;
  for (let i = 0; i < view.length; i++) {
    const ch = withoutLiterals[i];
    if (subqueryDepth > 0) {
      if (ch === '(') subqueryDepth++;
      if (ch === ')') subqueryDepth--;
      view[i] = ' ';
    } else if (ch === '(' && /^\s*SELECT\b/i.test(withoutLiterals.slice(i + 1))) {
      subqueryDepth = 1;
      view[i] = ' ';
    }
  }
  return view.join('');
}

/**
 * Turn a caller-supplied SOQL query into one Salesforce accepts, without
 * changing what it asks for.
 *
 * Comments and a pasted trailing `;` are removed and SQL-style quoting is
 * repaired (see stripSoqlComments). On an ungrouped aggregate other than
 * COUNT(), Salesforce refuses a LIMIT, so one is dropped; an explicit
 * COUNT() LIMIT bounds the count and is kept. Two shapes carry a limit
 * Salesforce itself sets, applied here so the query is not refused:
 * FIELDS(ALL) and FIELDS(CUSTOM) need a LIMIT of at most 200, and a GROUP BY
 * query cannot be paged with nextRecordsUrl, so with no LIMIT it gets one
 * batch of 2,000 rows (Salesforce refuses one that would return more).
 * Nothing else is added or clamped: the caller's own LIMIT stands, and with
 * none Salesforce sends its first batch of up to 2,000 records plus
 * nextRecordsUrl for the rest.
 */
export function normalizeSoql(rawQuery: string): string {
  const { text, endedInLiteral } = stripSoqlComments(rawQuery);
  const cleaned = text.trim();
  // Callers routinely paste a SQL-style statement terminator. SOQL has none,
  // and a trailing `;` would otherwise hide the LIMIT/OFFSET clauses from the
  // matchers below and reach Salesforce as a syntax error. A `;` inside a string literal is
  // data, so only strip when the query did not end inside an unterminated one
  // (a closed literal can never be the trailing run the pattern matches).
  let base = endedInLiteral ? cleaned : cleaned.replace(/[;\s]*;[;\s]*$/, '').trimEnd();
  let forClause = '';
  const forMatch = base.match(/\s+FOR\s+(VIEW|REFERENCE)\s*$/i);
  if (forMatch) {
    forClause = forMatch[0];
    base = base.slice(0, forMatch.index);
  }
  let offsetClause = '';
  const offsetMatch = base.match(/^([\s\S]*?)\s+OFFSET\s+(\d+)\s*$/i);
  if (offsetMatch) {
    base = offsetMatch[1];
    offsetClause = ` OFFSET ${offsetMatch[2]}`;
  }
  const limitMatch = base.match(/^([\s\S]*?)\s+LIMIT\s+(\d+)\s*$/i);
  const view = queryKeywordView(base);
  const selectList = /\bSELECT\b([\s\S]*?)\bFROM\b/i.exec(view)?.[1] ?? '';
  const isAggregate = /\b(COUNT|COUNT_DISTINCT|SUM|AVG|MIN|MAX)\s*\(/i.test(selectList);
  if (isAggregate && !/\bGROUP\s+BY\b/i.test(view)) {
    const isCountAll = /^\s*COUNT\s*\(\s*\)\s*$/i.test(selectList);
    const aggregateHead = limitMatch && !isCountAll ? limitMatch[1].trimEnd() : base;
    return `${aggregateHead}${offsetClause}${forClause}`;
  }
  const head = limitMatch ? limitMatch[1].trimEnd() : base.trimEnd();
  const callerLimit = limitMatch ? Number(limitMatch[2]) : undefined;
  if (/\bFIELDS\s*\(\s*(ALL|CUSTOM)\s*\)/i.test(selectList)) {
    const limit = Math.min(callerLimit ?? SALESFORCE_FIELDS_ALL_MAX_ROWS, SALESFORCE_FIELDS_ALL_MAX_ROWS);
    return `${head} LIMIT ${limit}${offsetClause}${forClause}`;
  }
  if (callerLimit === undefined && /\bGROUP\s+BY\b/i.test(view)) {
    return `${head} LIMIT ${SALESFORCE_MAX_RECORDS_PER_RESPONSE}${offsetClause}${forClause}`;
  }
  return `${base.trimEnd()}${offsetClause}${forClause}`;
}

// Salesforce's own rule: a query selecting FIELDS(ALL) or FIELDS(CUSTOM) must
// have LIMIT 200 or less.
const SALESFORCE_FIELDS_ALL_MAX_ROWS = 200;

// A query locator is the last part of the nextRecordsUrl a result carries,
// e.g. https://<org>/services/data/v59.0/query/01gD0000002HU6KIAW-2000: a
// record ID, a dash and an offset. Only that shape is accepted, and only the
// locator is used: jsforce builds the request on the connected org's own
// query URL, so next_records_url can only ever continue a query there, never
// reach another endpoint or host.
const NEXT_RECORDS_URL = /^(?:(?:https:\/\/[^/\s]+)?\/services\/data\/v\d+\.\d+\/query\/)?([A-Za-z0-9]{15,18}-\d+)$/;

function queryLocator(nextRecordsUrl: string): string {
  const match = NEXT_RECORDS_URL.exec(nextRecordsUrl.trim());
  if (!match) {
    throw new ConnectorError(
      'next_records_url is not a Salesforce query locator',
      'INVALID_NEXT_RECORDS_URL',
      'Pass the nextRecordsUrl value from the previous result exactly as it was returned.',
    );
  }
  return match[1];
}

const DELETE_REFUSAL_CODES = new Set([
  'DELETE_FAILED', 'CANNOT_DELETE_ENTITY', 'DEPENDENCY_EXISTS', 'ENTITY_IS_DELETED',
  'INSUFFICIENT_ACCESS', 'INSUFFICIENT_ACCESS_OR_READONLY',
  'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY', 'INVALID_CROSS_REFERENCE_KEY',
  'INVALID_ID_FIELD', 'INVALID_TYPE', 'MALFORMED_ID', 'NOT_FOUND',
  'FIELD_CUSTOM_VALIDATION_EXCEPTION', 'METHOD_NOT_ALLOWED', 'UNABLE_TO_LOCK_ROW',
  'ERROR_HTTP_400', 'ERROR_HTTP_403', 'ERROR_HTTP_404', 'ERROR_HTTP_405',
]);

function deleteOutcomeUnknown(): ConnectorError {
  return new ConnectorError(
    'Salesforce did not confirm whether the record was deleted.',
    'DELETE_OUTCOME_UNKNOWN',
    'The record may have been deleted. Look it up by ID in the same Salesforce account before trying again.',
  );
}

class DeleteSessionRejected extends Error {}

const recordName = z.string().regex(/\S/, 'Use the exact, non-blank Name.');
// Reject directional embeddings, overrides and isolates while allowing shaping characters.
const unsafeNameCharacter = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;
const visibleNameBase = /[^\p{White_Space}\p{Mark}\p{Default_Ignorable_Code_Point}\u2800]/u;

const currentName = recordName.refine(
  name => visibleNameBase.test(name) && !unsafeNameCharacter.test(name),
  'Use the exact Name with visible text and no unsafe formatting, such as control characters or directional overrides.',
);

const recordIdentity = z.object({
  Id: z.string().regex(SALESFORCE_ID_SHAPE),
  attributes: z.object({ type: z.string() }).optional(),
  Name: z.unknown().optional(),
});

function recordCheckFailed(): ConnectorError {
  return new ConnectorError(
    'Could not verify the Salesforce record. Nothing was deleted.',
    'RECORD_CHECK_FAILED',
    'Check the object, ID and read access before trying again.',
  );
}

function nameUnavailable(): ConnectorError {
  return new ConnectorError(
    'The record has no readable Name. Nothing was deleted.',
    'RECORD_NAME_UNAVAILABLE',
    'This tool requires a non-blank Name field visible to the signed-in user.',
  );
}

class RecordHttpApi extends HttpApi<Schema> {
  private readonly method: 'GET' | 'DELETE';

  constructor(conn: Connection, options: { method: 'GET' } | { method: 'DELETE'; transport: DeleteTransport; noContentResponse: object }) {
    const { method, ...transportOptions } = options;
    super(conn, { followRedirect: false, retry: { maxRetries: 0, methods: [] }, ...transportOptions });
    this.method = method;
  }

  // JSforce's automatic 401 resend is separate from the transport retry policy.
  override getRefreshDelegate() {
    return undefined;
  }

  // JSforce normally treats most redirects as response bodies.
  override isErrorResponse(response: HttpResponse): boolean {
    return response.statusCode !== (this.method === 'GET' ? 200 : 204);
  }

  override async getError(response: HttpResponse): Promise<Error> {
    const status = response.statusCode;
    if (this.method === 'DELETE' && status === 421) return deleteOutcomeUnknown();
    const error = await super.getError(response);
    const code = 'errorCode' in error ? error.errorCode : undefined;
    if (status === 401 && code === 'INVALID_SESSION_ID' && this.isSessionExpired(response)) {
      return new DeleteSessionRejected('INVALID_SESSION_ID');
    }
    if (this.method === 'GET') {
      return status === 400 && code === 'INVALID_FIELD' ? nameUnavailable() : recordCheckFailed();
    }
    if (status === 401 || (status >= 400 && status < 500 && typeof code === 'string' && DELETE_REFUSAL_CODES.has(code))) {
      return new ConnectorError(
        'Salesforce refused to delete the record.',
        'DELETE_REFUSED',
        'Check the record by ID, your Salesforce Delete permission, and any dependencies before trying again.',
      );
    }
    return deleteOutcomeUnknown();
  }
}

async function deleteRecord(
  conn: Connection,
  args: { current_name: string; object_name: string; id: string },
  signal: AbortSignal,
): Promise<ConnectorError | undefined> {
  const path = `/sobjects/${args.object_name}/${args.id}`;
  const read = new RecordHttpApi(conn, { method: 'GET' });
  // Only JSforce's HTTP 204 path returns this exact object.
  const deleted = {};
  const refresh = conn._refreshDelegate;
  const attempt = async () => {
    const url = conn._normalizeUrl(path);
    const token = conn.accessToken;
    let body: unknown;
    try {
      body = await read.request({ method: 'GET', url: `${url}?fields=Id,Name` });
    } catch (error) {
      if (error instanceof DeleteSessionRejected || error instanceof ConnectorError) return error;
      return recordCheckFailed();
    }
    const record = recordIdentity.safeParse(body);
    // Salesforce can return an 18-character ID for a case-sensitive 15-character request.
    if (!record.success || record.data.Id.slice(0, args.id.length) !== args.id ||
        (record.data.attributes && record.data.attributes.type !== args.object_name)) {
      return recordCheckFailed();
    }
    if (!recordName.safeParse(record.data.Name).success) return nameUnavailable();
    if (record.data.Name !== args.current_name) {
      return new ConnectorError(
        'The record’s Name differs from current_name. Nothing was deleted.',
        'RECORD_NAME_MISMATCH',
        'Read the Id and Name fields for this ID. Use the exact Name without any wrapper.',
      );
    }
    const checkSend = () => signal.aborted || !token || conn.accessToken !== token ||
      conn._normalizeUrl(path) !== url || refresh?.isRefreshing() ? recordCheckFailed() : undefined;
    const failure = checkSend();
    if (failure) return failure;
    const write = new RecordHttpApi(conn, {
      method: 'DELETE', transport: new DeleteTransport(signal, checkSend), noContentResponse: deleted,
    });
    try {
      const response = await write.request({ method: 'DELETE', url });
      return response === deleted ? undefined : deleteOutcomeUnknown();
    } catch (error) {
      if (error instanceof DeleteSessionRejected || error instanceof ConnectorError) return error;
      return deleteOutcomeUnknown();
    }
  };

  await refresh?.waitRefresh();
  const sentAt = Date.now();
  let outcome = await attempt();
  if (outcome instanceof DeleteSessionRejected && refresh) {
    await refresh.refresh(sentAt);
    outcome = await attempt();
  }
  // Reuse shared reconnect guidance and cache handling for rejected sessions.
  if (outcome instanceof DeleteSessionRejected) throw outcome;
  return outcome;
}

export function registerQueryTools(server: McpServer): void {
  server.registerTool(
    'salesforce_query',
    {
      description: `Execute a raw SOQL query. For advanced queries only — prefer dedicated tools for standard operations. Requires query (or its alias soql). Salesforce returns up to 2,000 records at a time (fewer when the records are too wide to send at once); when more are left the result has done=false and a nextRecordsUrl, which you pass back as next_records_url (with no query) to get the next batch. totalSize is the full count. Add a LIMIT when you need only a few records. Salesforce's own limits: FIELDS(ALL) and FIELDS(CUSTOM) return at most 200 records (page with OFFSET), and a GROUP BY query returns one batch of at most 2,000 rows with no nextRecordsUrl, so narrow the WHERE clause if you need more groups.`,
      inputSchema: z.object({
        query: z.string().min(1).optional().describe('SOQL query string'),
        soql: z.string().min(1).optional().describe('Alias of query.'),
        next_records_url: z.string().min(1).optional().describe('The nextRecordsUrl from a previous result, to fetch its next batch. Use instead of query.'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      const request: { locator: string } | { soql: string } = args.next_records_url !== undefined
        ? { locator: queryLocator(args.next_records_url) }
        : { soql: normalizeSoql(requireArg({ query: args.query, soql: args.soql })) };
      return withConnection(undefined, async (conn) => {
        return queryRecordsReply(
          (options) => ('locator' in request
            // jsforce types queryMore's options as complete, but fills in the
            // defaults itself, as it does for query.
            ? conn.queryMore(request.locator, options as Parameters<typeof conn.queryMore>[1])
            : conn.query(request.soql, options)),
          (records) => sanitizeRecords(records, 'salesforce:query:records'),
        );
      });
    }),
  );

  server.registerTool(
    'salesforce_describe_object',
    {
      description: `Get object metadata and field definitions. Returns field names, types, and required flags, and for picklist and multipicklist fields picklistValues: the active values ({ value, label }; value is the API value to write) in the org's own order. That order is how the org lists them; it is a progression only where the field is one, such as a status or stage. Requires object_name (or its alias object). Common objects: Account, Contact, Opportunity, Lead, Case, Task.`,
      inputSchema: z.object({
        object_name: z.string().min(1).optional().describe('Object API name (Account, Contact, Opportunity, Lead, CustomObject__c)'),
        object: z.string().min(1).optional().describe('Alias of object_name.'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      const objectName = requireArg({ object_name: args.object_name, object: args.object });
      validateObjectName(objectName);
      return withConnection(undefined, async (conn) => {
        const metadata = await conn.sobject(objectName).describe();
        // Labels and record-type names are org-authored text — envelope them;
        // field API names stay raw (they are identifiers, reused in queries).
        return JSON.stringify({
          ok: true,
          name: metadata.name,
          label: wrapUntrusted(metadata.label, 'salesforce:describe_object:label'),
          labelPlural: wrapUntrusted(metadata.labelPlural, 'salesforce:describe_object:labelPlural'),
          fields: metadata.fields.map((f) => ({
            name: f.name,
            label: wrapUntrusted(f.label, 'salesforce:describe_object:field_label'),
            type: f.type,
            required: !f.nillable && !f.defaultedOnCreate,
            updateable: f.updateable,
            createable: f.createable,
            ...(f.type === 'picklist' || f.type === 'multipicklist'
              ? {
                  picklistValues: sanitizeExternalData(
                    (f.picklistValues ?? []).filter((v) => v.active).map((v) => ({ value: v.value, label: v.label ?? v.value })),
                    'salesforce:describe_object:picklist_values',
                  ),
                }
              : {}),
          })),
          recordTypeInfos: sanitizeRecords(metadata.recordTypeInfos, 'salesforce:describe_object:recordTypeInfos'),
        });
      });
    }),
  );

  server.registerTool(
    'salesforce_list_objects',
    {
      description: `List available Salesforce sObjects. Default shows custom objects only. Set custom_only=false to include standard objects.`,
      inputSchema: z.object({
        custom_only: z.boolean().optional().describe('Show only custom objects (default: true)'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      return withConnection(undefined, async (conn) => {
        const result = await conn.describeGlobal();
        let objects = result.sobjects.map((s) => ({
          name: s.name,
          label: wrapUntrusted(s.label, 'salesforce:list_objects:label'),
          queryable: s.queryable,
          createable: s.createable,
          updateable: s.updateable,
          custom: s.custom,
        }));
        const customOnly = args.custom_only !== false;
        if (customOnly) objects = objects.filter((o) => o.custom);
        return JSON.stringify({ ok: true, objects, count: objects.length });
      });
    }),
  );

  server.registerTool(
    'salesforce_create_record',
    {
      description: `Generic record creation for any Salesforce object. For standard objects, prefer dedicated tools.`,
      inputSchema: z.object({
        object_name: z.string().min(1).describe('sObject API name (e.g., Invoice__c, Case)'),
        fields: z.record(z.string(), z.unknown()).describe('Field-value pairs to set on the new record'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      validateObjectName(args.object_name);
      return withConnection(undefined, async (conn) => {
        const data: Record<string, unknown> = {};
        validateAndMergeCustomFields(data, args.fields);
        const result = await conn.sobject(args.object_name).create(data);
        if (!result.success) throw new ConnectorError(`Failed to create ${args.object_name} record`, 'CREATE_ERROR', formatVendorErrors(result.errors));
        return JSON.stringify({ ok: true, status: 'success', object: args.object_name, id: result.id });
      });
    }),
  );

  server.registerTool(
    'salesforce_update_record',
    {
      description: `Generic record update for any Salesforce object. For standard objects, prefer dedicated tools. Requires id (or its alias record_id).`,
      inputSchema: z.object({
        object_name: z.string().min(1).describe('sObject API name'),
        id: z.string().min(1).optional().describe('Salesforce record ID to update'),
        record_id: z.string().min(1).optional().describe('Alias of id.'),
        fields: z.record(z.string(), z.unknown()).describe('Field-value pairs to update'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      validateObjectName(args.object_name);
      const recordId = requireArg({ id: args.id, record_id: args.record_id });
      return withConnection(undefined, async (conn) => {
        const updateData: Record<string, unknown> = { Id: recordId };
        validateAndMergeCustomFields(updateData, args.fields);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await conn.sobject(args.object_name).update(updateData as any) as unknown as SaveResult;
        checkSaveResult(result, `Failed to update ${args.object_name} record`);
        return JSON.stringify({ ok: true, status: 'success', object: args.object_name, id: recordId });
      });
    }),
  );

  server.registerTool(
    'salesforce_delete_record',
    {
      description: 'Delete one Salesforce record by object API name and exact record ID only if its readable Name matches current_name. Objects without a readable Name are unsupported. Related records may also be deleted, and restoration is not always possible.',
      inputSchema: z.strictObject({
        current_name: currentName.describe('Exact value of the record’s Name field, without the untrusted-content wrapper. Preserve all characters, including spaces at either end. The name must contain visible text and cannot contain control characters, invalid Unicode, line or paragraph separators, or directional embeddings, overrides or isolates.'),
        object_name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).describe('sObject API name in exact API case (e.g., Account, Invoice__c)'),
        id: z.string().regex(SALESFORCE_ID_SHAPE).describe('Exact 15- or 18-character Salesforce record ID'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withErrorHandling(async (args, extra: { signal: AbortSignal }) => {
      validateObjectName(args.object_name);
      try {
        // A concurrent renewal failure must not replace a classified DELETE outcome.
        const outcome = await withConnection(undefined, conn => deleteRecord(conn, args, extra.signal));
        if (outcome) throw outcome;
        return JSON.stringify({ ok: true, status: 'success', object: args.object_name, id: args.id });
      } catch (error) {
        if (error instanceof ConnectorError) throw error;
        throw recordCheckFailed();
      }
    }),
  );

  server.registerTool(
    'salesforce_get_records',
    {
      description: `Generic record query for any Salesforce object. Requires object_name (or its alias sobject). For standard objects, prefer dedicated get tools.`,
      inputSchema: z.object({
        object_name: z.string().min(1).optional().describe('sObject API name'),
        sobject: z.string().min(1).optional().describe('Alias of object_name.'),
        fields: z.union([z.array(z.string()), z.string()]).optional().describe('Fields to SELECT (defaults to Id); array or comma-separated string'),
        record_id: z.string().min(1).optional().describe('Fetch one record by ID (adds an Id = ... condition)'),
        filters: z.array(z.object({
          field: z.string().describe('Field API name'),
          operator: z.enum(['=', '!=', '<', '>', '<=', '>=', 'LIKE']).describe('Comparison operator. LIKE matches the value literally, ignoring case: % and _ are not wildcards.'),
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]).describe(FILTER_VALUE_DESCRIPTION),
        }).meta(NO_UNDECLARED_KEYS)).optional().describe('WHERE conditions (AND-joined)'),
        limit: z.number().int().min(1).max(SALESFORCE_MAX_RECORDS_PER_RESPONSE).optional().describe(LIMIT_DESCRIPTION),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      const objectName = requireArg({ object_name: args.object_name, sobject: args.sobject });
      validateObjectName(objectName);
      return withConnection(undefined, async (conn) => {
        // Callers pass either a list or the comma-separated string they would
        // type into a SELECT; both land in the same field-name validator.
        const requestedFields = typeof args.fields === 'string'
          ? args.fields.split(',').map((f) => f.trim()).filter((f) => f.length > 0)
          : args.fields;
        const fields = validateFields(requestedFields || [], ['Id']);
        let soql = `SELECT ${fields.join(', ')} FROM ${objectName}`;
        const conditions: string[] = [];
        if (args.record_id) conditions.push(`Id = '${escapeSOQL(args.record_id)}'`);
        if (args.filters && args.filters.length > 0) {
          for (const filter of args.filters) {
            if (!isValidQueryFieldName(filter.field)) {
              throw new ConnectorError(`Invalid filter field name: "${filter.field}"`, 'INVALID_FIELD_NAMES', 'Use field API names or relationship paths such as Owner.Name; each segment must start with a letter and contain only letters, numbers, and underscores');
            }
            if (!ALLOWED_FILTER_OPERATORS.has(filter.operator)) {
              throw new ConnectorError(`Invalid filter operator: "${filter.operator}"`, 'INVALID_OPERATOR', `Allowed: ${[...ALLOWED_FILTER_OPERATORS].join(', ')}`);
            }
            let formattedValue: string;
            if (typeof filter.value === 'string' && filter.operator !== 'LIKE' && SOQL_DATE_LITERAL.test(filter.value)) {
              formattedValue = filter.value;
            } else if (typeof filter.value === 'string') {
              const escape = filter.operator === 'LIKE' ? escapeSOQLLike : escapeSOQL;
              formattedValue = `'${escape(filter.value)}'`;
            } else {
              formattedValue = `${filter.value}`;
            }
            conditions.push(`${filter.field} ${filter.operator} ${formattedValue}`);
          }
        }
        if (conditions.length > 0) soql += ` WHERE ${conditions.join(' AND ')}`;
        const limit = Math.min(Math.max(1, args.limit ?? 50), SALESFORCE_MAX_RECORDS_PER_RESPONSE);
        soql += ` LIMIT ${limit}`;
        return queryRecordsReply((options) => conn.query(soql, options), (records) => sanitizeRecords(records, 'salesforce:get_records:records'));
      });
    }),
  );
}
