import { z } from 'zod';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { isAbsolute } from 'node:path';
import { parseIfValid } from './tools/input-schemas.js';

/** Negotiation is connection-scoped; the selected mode belongs to one SDK request. */
export const FILE_READ_CAPABILITIES = { experimental: { 'files/readModes': { version: 1 } } };
// The first bad read stops the check of the list. A union passes on a branch's continuable
// problem, and numeric checks, refinements and the unknown-key check continue unless they abort,
// so each check here sets { abort: true }, and unknown keys are refused by a key check in front.
const locationSchema = z.array(z.union([z.string(), z.number().int({ abort: true }).nonnegative({ abort: true })]));
const readShape = {
  location: locationSchema, rawPath: z.string(), canonicalPath: z.string().refine(isAbsolute, { abort: true }),
};
const readKeys = new Set(Object.keys(readShape));
const allowedReadSchema = z.custom<unknown>(value => typeof value === 'object' && value !== null && !Array.isArray(value)
  && Object.keys(value).every(key => readKeys.has(key)), { abort: true }).pipe(z.object(readShape).strict());
export const readModeSchema = z.discriminatedUnion('mode', [
  z.object({ version: z.literal(1), mode: z.literal('central'), reads: z.array(allowedReadSchema) }).strict(),
  z.object({ version: z.literal(1), mode: z.literal('standalone') }).strict(),
]);
export type FileReadContext = z.infer<typeof readModeSchema>;
const capabilitiesSchema = z.object({ experimental: z.object({
  'files/readModes': z.object({ version: z.literal(1) }).passthrough(),
}).passthrough() }).passthrough();
const extraSchema = z.object({ _meta: z.object({ 'files/readMode': readModeSchema }).passthrough() }).passthrough();

/** Pass SDK extra here, never model arguments or arguments._meta. */
export function fileReadContext(capabilities: unknown, extra: unknown): FileReadContext {
  if (!capabilitiesSchema.safeParse(capabilities).success) return { version: 1, mode: 'standalone' };
  // Checked like tool arguments: the first bad read stops the check, with no problem built for each one.
  const parsed = parseIfValid(extraSchema, extra);
  if (parsed) return parsed._meta['files/readMode'];
  throw new McpError(ErrorCode.InvalidParams, 'Negotiated file reads require valid request files/readMode metadata.');
}

/** Exact concrete operand lookup only; canonicalization and permission belong to the host. */
export function centralReadPath(context: FileReadContext | undefined, rawPath: string, location: (string | number)[]): string | undefined {
  if (!context || context.mode === 'standalone') return undefined;
  const matches = context.reads.filter(read => read.rawPath === rawPath &&
    read.location.length === location.length && read.location.every((part, index) => part === location[index]));
  if (matches.length !== 1) throw new McpError(ErrorCode.InvalidParams, 'Central file read requires exactly one allowed concrete operand.');
  return matches[0].canonicalPath;
}
