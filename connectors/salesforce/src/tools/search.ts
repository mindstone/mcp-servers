import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { NO_UNDECLARED_KEYS } from '../input-schema-meta.js';
import { withErrorHandling, escapeSOSL, sanitizeRecords, requireArg, SALESFORCE_MAX_RECORDS_PER_RESPONSE } from '../utils.js';
import { withConnection } from '../client.js';

// Allowlisted object names + fixed RETURNING field lists: the only caller
// input reaching the SOSL string is the (escaped) search term, so object and
// field names can never be an injection vector.
const SEARCHABLE_OBJECTS = {
  Account: 'Account(Id, Name, Industry, Type)',
  Contact: 'Contact(Id, FirstName, LastName, Email, Title, AccountId)',
  Lead: 'Lead(Id, FirstName, LastName, Company, Email, Status)',
  Opportunity: 'Opportunity(Id, Name, StageName, Amount, CloseDate, AccountId)',
  Case: 'Case(Id, CaseNumber, Subject, Status, Priority)',
  Task: 'Task(Id, Subject, Status, Priority, ActivityDate)',
  Event: 'Event(Id, Subject, StartDateTime, EndDateTime)',
} as const;

type SearchableObject = keyof typeof SEARCHABLE_OBJECTS;

const DEFAULT_OBJECTS: SearchableObject[] = ['Account', 'Contact', 'Lead', 'Opportunity'];

export function registerSearchTools(server: McpServer): void {
  server.registerTool(
    'salesforce_search',
    {
      description: `Cross-object full-text search (SOSL). Use for "find anything mentioning X" requests — searches names, emails, and other indexed text fields at once. Requires search_term (or its alias query). Defaults to Account, Contact, Lead, Opportunity; pass objects to widen or narrow. Max 2000 results, the most SOSL returns (default: 200); the response's "truncated" flag is true when more matches may exist beyond the limit.`,
      inputSchema: z.object({
        search_term: z.string().min(2).optional().describe('Text to search for (min 2 characters); reserved SOSL characters are escaped automatically'),
        query: z.string().min(2).optional().describe('Alias of search_term.'),
        returnJson: z.boolean().optional().describe('Accepted and ignored — output is always JSON.'),
        objects: z
          .array(z.enum(['Account', 'Contact', 'Lead', 'Opportunity', 'Case', 'Task', 'Event']))
          .optional()
          .describe('Objects to search (default: Account, Contact, Lead, Opportunity)'),
        limit: z.number().int().min(1).max(SALESFORCE_MAX_RECORDS_PER_RESPONSE).optional().describe('Max total results 1-2000, the most SOSL returns (default: 200)'),
      }).meta(NO_UNDECLARED_KEYS),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withErrorHandling(async (args) => {
      const searchTerm = requireArg({ search_term: args.search_term, query: args.query });
      return withConnection(undefined, async (conn) => {
        const objects = (args.objects && args.objects.length > 0 ? args.objects : DEFAULT_OBJECTS) as SearchableObject[];
        const returning = objects.map((o) => SEARCHABLE_OBJECTS[o]).join(', ');
        const limit = Math.min(Math.max(1, args.limit ?? 200), SALESFORCE_MAX_RECORDS_PER_RESPONSE);
        // Probe with one extra record so the caller can tell a complete result
        // apart from one clipped at the limit — SOSL returns no total count.
        // At SOSL's own 2,000 ceiling there is no room to probe, so a full
        // page counts as possibly truncated.
        const probe = Math.min(limit + 1, SALESFORCE_MAX_RECORDS_PER_RESPONSE);
        const sosl = `FIND {${escapeSOSL(searchTerm)}} IN ALL FIELDS RETURNING ${returning} LIMIT ${probe}`;
        const result = await conn.search(sosl);
        const allRecords = result.searchRecords ?? [];
        const truncated = allRecords.length > limit || allRecords.length >= SALESFORCE_MAX_RECORDS_PER_RESPONSE;
        const records = truncated ? allRecords.slice(0, limit) : allRecords;
        return JSON.stringify({
          ok: true,
          records: sanitizeRecords(records, 'salesforce:search:records'),
          count: records.length,
          truncated,
        });
      });
    }),
  );
}
