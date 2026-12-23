import { z } from 'zod';

const text = z.string().refine((value) => value.trim() !== '', 'must not be empty; leave it out instead');
const filterValue = z.union([z.string(), z.number(), z.boolean()]);

const FilterSchema = z.object({
  propertyName: text,
  operator: text,
  value: z.union([filterValue, z.array(filterValue)]).optional(),
  values: z.array(filterValue).optional(),
  highValue: filterValue.optional(),
}).strict().refine(
  ({ operator, value, values }) => /HAS_PROPERTY$/.test(operator) || value !== undefined || values !== undefined,
  'needs a value',
);

const SearchArgumentsSchema = z.object({
  query: z.string().optional(),
  filters: z.array(FilterSchema).optional(),
  properties: z.array(text).optional(),
  limit: z.number().int().min(1).optional(),
  after: text.optional(),
}).strict();

const notGiven = (key: string, value: unknown) =>
  (value === null && key in SearchArgumentsSchema.shape) || (key === 'query' && typeof value === 'string' && !value.trim());

/**
 * Every record search takes the same arguments. One that is unknown or unusable fails here, before
 * anything is searched: dropped quietly, it would leave a wider list that looks like the answer.
 * Null and a blank query ask for nothing, so they count as not given and never reach HubSpot.
 */
export function readSearchArguments<T extends object>(args: T, takesQuery = true): T {
  const given = Object.fromEntries(Object.entries(args).filter(([key, value]) => !notGiven(key, value)));
  const parsed = SearchArgumentsSchema.safeParse(given);
  if (parsed.success) return given as T;
  const problems = parsed.error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.join('.');
    if (issue.code !== 'unrecognized_keys') return `${path}: ${issue.message}`;
    return `${issue.keys.slice(0, 5).map((key) => (path ? `${path}.${key}` : key).slice(0, 100)).join(', ')}: not an argument of this search`;
  });
  throw new Error(JSON.stringify({
    error: `Nothing was searched, because of these arguments. ${problems.join('. ')}.`,
    errorCode: 'INVALID_ARGUMENTS',
    suggestion: `Use only filters (a list of { propertyName, operator, value }, all of which must match), ${takesQuery ? 'query, ' : ''}properties (a list of names), limit (a whole number from 1) and after (the cursor from paging.next.after). Leave out what you do not need.`,
  }));
}
