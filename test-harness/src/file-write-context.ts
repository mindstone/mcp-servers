import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';

/** Negotiation is connection-scoped; authority belongs to one SDK request. */
export const FILE_WRITE_CAPABILITIES = { experimental: { 'files/writeModes': { version: 1 } } };

export function fileReadWriteCapabilities(readCapabilities: { experimental: Record<string, unknown> }, experimental: Record<string, unknown> = {}) {
  return { experimental: { ...readCapabilities.experimental, ...FILE_WRITE_CAPABILITIES.experimental, ...experimental } };
}

/** A missing or redirected parent is mapped to the connector's own error. */
export function isAuthorisedWriteParent(parent: string): boolean {
  try {
    return realpathSync(parent) === parent;
  } catch {
    return false;
  }
}
const locationSchema = z.array(z.union([z.string(), z.number().int().nonnegative()]));
const allowedWriteSchema = z.object({
  location: locationSchema, rawPath: z.string(), canonicalPath: z.string().refine(isAbsolute),
  target: z.enum(['file', 'parent']),
}).strict();
export const writeModeSchema = z.discriminatedUnion('mode', [
  z.object({ version: z.literal(1), mode: z.literal('central'), writes: z.array(allowedWriteSchema) }).strict(),
  z.object({ version: z.literal(1), mode: z.literal('standalone') }).strict(),
]);
export type FileWriteContext = z.infer<typeof writeModeSchema>;
const capabilitiesSchema = z.object({ experimental: z.object({
  'files/writeModes': z.object({ version: z.literal(1) }).passthrough(),
}).passthrough() }).passthrough();
const extraSchema = z.object({ _meta: z.object({ 'files/writeMode': writeModeSchema }).passthrough() }).passthrough();

/** Pass SDK extra here, never model arguments or arguments._meta. */
export function fileWriteContext(capabilities: unknown, extra: unknown): FileWriteContext {
  if (!capabilitiesSchema.safeParse(capabilities).success) return { version: 1, mode: 'standalone' };
  const parsed = extraSchema.safeParse(extra);
  if (!parsed.success) throw new Error('Negotiated file writes require valid request files/writeMode metadata.');
  return parsed.data._meta['files/writeMode'];
}

/** For parent outputs the canonical path is the authorised folder itself. */
export function centralWritePath(context: FileWriteContext | undefined, rawPath: string, location: (string | number)[], target: 'file' | 'parent' = 'file'): string | undefined {
  if (!context || context.mode === 'standalone') return undefined;
  const matches = context.writes.filter(write => write.rawPath === rawPath && write.target === target &&
    write.location.length === location.length && write.location.every((part, index) => part === location[index]));
  if (matches.length !== 1) throw new Error('Central file write requires exactly one allowed concrete operand.');
  return matches[0].canonicalPath;
}
