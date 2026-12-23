import { z } from 'zod';
import { escapeUntrustedTags } from '../untrusted-content.js';
import { MAX_SEARCH_LIST_ENTRIES } from './input-limits.js';

const isText = (value: unknown) => typeof value === 'string' && value.trim() !== '';
const isValue = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value);
const VALUE_MESSAGE = 'must be text, a number, or true or false';

/**
 * Checks a list entry by entry, up to the first bad one. zod's own array keeps an error for every
 * bad entry, so a long list of them fills the memory. The length is checked before any entry.
 */
function checkList(list: unknown, context: z.RefinementCtx, entry: z.ZodTypeAny, message: string): void {
  if (!Array.isArray(list)) {
    context.addIssue({ code: 'custom', message });
    return;
  }
  if (list.length > MAX_SEARCH_LIST_ENTRIES) {
    context.addIssue({ code: 'custom', message: `has ${list.length} entries, over the limit of ${MAX_SEARCH_LIST_ENTRIES}; send far fewer, as HubSpot takes at most 3,000 characters for a whole search` });
    return;
  }
  for (const [index, value] of list.entries()) {
    const { error } = entry.safeParse(value);
    if (!error) continue;
    for (const issue of error.issues) context.addIssue({ ...issue, path: [index, ...issue.path] });
    return;
  }
}
const listOf = (entry: z.ZodTypeAny, message: string) => z.unknown().superRefine((list, context) => checkList(list, context, entry, message));

const PropertyName = z.custom(isText, 'must be a property name');
const FilterValue = z.custom(isValue, VALUE_MESSAGE);
const FilterSchema = z.object({
  propertyName: PropertyName,
  operator: z.custom(isText, 'must be an operator, such as EQ'),
  value: z.unknown().superRefine((value, context) => {
    if (value !== undefined && !isValue(value)) checkList(value, context, FilterValue, `${VALUE_MESSAGE}, or a list of these`);
  }),
  values: listOf(FilterValue, 'must be a list, such as ["a", "b"]').optional(),
  highValue: FilterValue.optional(),
}, { invalid_type_error: 'must be { propertyName, operator, value }' }).strict().refine(
  ({ operator, value, values }) => /HAS_PROPERTY$/.test(String(operator)) || value !== undefined || values !== undefined,
  'needs a value (for IN and NOT_IN: values, a list; for BETWEEN: value and highValue)',
);

const SearchArgumentsSchema = z.object({
  query: z.string({ invalid_type_error: 'must be text' }).optional(),
  filters: listOf(FilterSchema, 'must be a list of { propertyName, operator, value }, also for a single filter').optional(),
  properties: listOf(PropertyName, 'must be a list of property names, such as ["name"]').optional(),
  limit: z.custom((value) => Number.isInteger(value) && (value as number) >= 1, 'must be a whole number, 1 to 200; leave it out for 10').optional(),
  after: z.string({ invalid_type_error: 'must be the text in paging.next.after of the page before; leave it out for the first page' }).optional(),
}).strict();

/**
 * The published form of what `readSearchArguments` accepts. Leave `query` out for a search that takes none.
 * Not published, so that nobody is invited to send it: null for an argument not given, or a blank query
 * where none is taken.
 * Nor can it say which operators need a value, except in the description.
 */
export function searchInputSchema(query?: string, ownProperties: Record<string, unknown> = {}) {
  const value = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] };
  const values = { type: 'array', items: value, maxItems: MAX_SEARCH_LIST_ENTRIES };
  return {
    type: 'object' as const,
    properties: {
      ...ownProperties,
      ...(query ? { query: { type: 'string', description: query } } : {}),
      filters: {
        type: 'array',
        maxItems: MAX_SEARCH_LIST_ENTRIES,
        description: 'Filters, all of which must match. For either-or, use IN when it is one property with exact values; otherwise make one search for each case.',
        items: {
          type: 'object',
          properties: {
            propertyName: { type: 'string', pattern: '\\S', description: 'Internal name of the property' },
            operator: {
              type: 'string',
              pattern: '\\S',
              description: 'EQ, NEQ, LT, LTE, GT, GTE, CONTAINS_TOKEN, NOT_CONTAINS_TOKEN (value); IN, NOT_IN (values, in lower case for text); BETWEEN (value and highValue); HAS_PROPERTY, NOT_HAS_PROPERTY (no value)',
            },
            value: { anyOf: [...value.anyOf, values], description: 'What to compare with. Needed by every operator except IN and NOT_IN, which take values, and HAS_PROPERTY and NOT_HAS_PROPERTY.' },
            values: { ...values, description: 'The list for IN and NOT_IN' },
            highValue: { ...value, description: 'The upper end for BETWEEN' },
          },
          required: ['propertyName', 'operator'],
          additionalProperties: false,
        },
      },
      properties: {
        type: 'array',
        items: { type: 'string', pattern: '\\S' },
        maxItems: MAX_SEARCH_LIST_ENTRIES,
        description: 'Names of the properties to return (default: basic info)',
      },
      limit: { type: 'integer', minimum: 1, description: 'Results per page (default 10, max 200)' },
      after: {
        type: 'string',
        description: 'Pagination cursor from paging.next.after. Repeat the same search with this value until paging.next.after is absent.',
      },
    },
    required: Object.keys(ownProperties),
    additionalProperties: false as const,
  };
}

const FILTERS_HINT = 'use filters, a list of { propertyName, operator, value }';
const SORT_HINT = 'these searches cannot sort; leave it out, read every page with after, then sort';
const AFTER_HINT = 'use after, with the text in paging.next.after of the page before';
const LIMIT_HINT = 'use limit, at most 200, and read further pages with after';
const PROPERTIES_HINT = 'use properties, a list of names';
const OTHER_HINT = 'if it is a property the records must match, put it in filters; otherwise leave it out';
const ACCOUNT_HINT = 'leave it out: the connected account is searched. To find records by email address, use filters';

/** What to send instead of an argument these searches do not have, by its name in lower case. */
const INSTEAD = new Map(Object.entries({
  filtergroups: 'use filters, all of which must match; for groups of which any may match, make one search for each group',
  filter: FILTERS_HINT, where: FILTERS_HINT,
  sorts: SORT_HINT, sort: SORT_HINT, sortby: SORT_HINT, orderby: SORT_HINT,
  offset: AFTER_HINT, page: AFTER_HINT, cursor: AFTER_HINT, pagetoken: AFTER_HINT,
  pagesize: LIMIT_HINT, count: LIMIT_HINT, maxresults: LIMIT_HINT,
  fields: PROPERTIES_HINT, property: PROPERTIES_HINT, select: PROPERTIES_HINT,
  email: ACCOUNT_HINT, account: ACCOUNT_HINT, accountemail: ACCOUNT_HINT,
  objecttype: 'this tool searches one type; use search_hubspot_object for any other',
  associations: 'searches do not return associations; leave it out and call get_hubspot_associations for a record you found',
}));
const NO_QUERY_HINT = 'use filters, or search_hubspot_object, which takes a query';
const TEXT_QUERY_NAMES = ['q', 'search', 'searchterm', 'text'];
const FILTER_INSTEAD = new Map(Object.entries({
  property: 'use propertyName', field: 'use propertyName', name: 'use propertyName', op: 'use operator', high: 'use highValue',
}));

/** An unknown argument's name can be any text: one that is not a plain name is quoted, with hidden characters and envelope tags escaped. */
function shownName(key: string): string {
  const name = key.slice(0, 100);
  if (/^[\w.-]+$/.test(name)) return name;
  const visible = JSON.stringify(name).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (hidden) =>
    hidden.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
  return escapeUntrustedTags(visible);
}

function unknownArgument(key: string, path: string, takesQuery: boolean): string {
  const name = key.toLowerCase();
  if (path) return `not part of a filter; ${FILTER_INSTEAD.get(name) ?? 'use only propertyName, operator, value, values and highValue'}`;
  return `not an argument of this search; ${TEXT_QUERY_NAMES.includes(name) ? (takesQuery ? 'use query' : NO_QUERY_HINT) : INSTEAD.get(name) ?? OTHER_HINT}`;
}

const notGiven = (key: string, value: unknown) => (value === null && Object.hasOwn(SearchArgumentsSchema.shape, key))
  || (['query', 'after'].includes(key) && typeof value === 'string' && !value.trim());

/**
 * Every record search takes the same arguments. One that is unknown or unusable fails here, before
 * anything is searched: dropped quietly, it would leave a wider list that looks like the answer.
 * Null, a blank query and a blank after (the first page) count as not given and never reach HubSpot.
 */
export function readSearchArguments<T extends object>(args: T, takesQuery = true): T {
  const given = Object.fromEntries(Object.entries(args).filter(([key, value]) => !notGiven(key, value)));
  const parsed = SearchArgumentsSchema.safeParse(given);
  if (parsed.success) return given as T;
  const problems = parsed.error.issues.flatMap((issue) => {
    const path = issue.path.join('.');
    if (path === 'query' && !takesQuery) return [`query: not an argument of this search; ${NO_QUERY_HINT}`];
    if (issue.code !== 'unrecognized_keys') return [`${path}: ${issue.message}`];
    return issue.keys.slice(0, 5).map((key) => `${path ? `${path}.` : ''}${shownName(key)}: ${unknownArgument(key, path, takesQuery)}`);
  }).slice(0, 5);
  throw new Error(JSON.stringify({
    error: `Nothing was searched, because of these arguments. ${problems.join('. ')}.`,
    errorCode: 'INVALID_ARGUMENTS',
    suggestion: `Besides what the tool requires, use only filters (a list of { propertyName, operator, value }, all of which must match), ${takesQuery ? 'query, ' : ''}properties (a list of names), limit (a whole number, 1 to 200) and after (the cursor from paging.next.after). Leave out what you do not need.`,
  }));
}
