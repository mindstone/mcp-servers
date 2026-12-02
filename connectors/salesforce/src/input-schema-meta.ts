/**
 * Advertise `additionalProperties: false` on tool input schemas.
 *
 * zod 4's JSON Schema conversion omits it for a plain `z.object`, so the host
 * would no longer see the strict gate. This is metadata, not `.strict()`: the
 * server itself keeps stripping undeclared keys rather than rejecting them.
 */
export const NO_UNDECLARED_KEYS = { additionalProperties: false } as const;
