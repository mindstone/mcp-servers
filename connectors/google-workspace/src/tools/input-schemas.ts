import { z } from 'zod';

export const string = z.string();
// Non-finite numbers are accepted for compatibility.
export const number = z.union([z.number(), z.nan()]);
export const boolean = z.boolean();
export const strings = z.array(string);
export const emailShape = { email: string.optional() };
export const baseSchema = z.object(emailShape);
export const baseMessage = 'Invalid email parameter - must be a string or undefined';
export const recordSchema = z.object({});
export const arraySchema = z.array(z.unknown());
export const objectOrArray = z.union([recordSchema, arraySchema]);
// One pass over the whole list, as 0.5.14 did: a union per request costs memory for every request
// of a large batch (GHSA-mrhx-c7xc-m3w5 is about the same per-item cost).
export const batchRequests = z.custom<Array<object>>(value => Array.isArray(value) && value.length > 0
  && value.every(request => typeof request === 'object' && request !== null));
export const writeControl = z.union([z.object({ requiredRevisionId: string.optional() }), arraySchema]);

/** Read the same nullish alias fallback as the handlers, for validation alone. */
export function aliased<S extends z.ZodTypeAny>(schema: S, aliases: Record<string, string>) {
  return z.preprocess(value => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    const args = value as Record<string, unknown>;
    const projected = { ...args };
    for (const [canonical, legacy] of Object.entries(aliases)) {
      projected[canonical] = args[canonical] ?? args[legacy];
    }
    return projected;
  }, schema);
}

/**
 * A tool's refusal message: fixed, or built from the few fields that decide its wording.
 * A builder reads those fields itself, so a refusal never lists the arguments' problems.
 */
export type ValidationMessage = string | ((args: unknown) => string);

/** Keeps the legacy error envelope while identifying argument failures for classification. */
export class InvalidArgumentsError extends Error {}

/**
 * The fields of arguments a z.object would check, or undefined when they are not an object.
 * Message builders read single fields through this, never the whole arguments.
 */
export function argumentFields(args: unknown): Record<string, unknown> | undefined {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
}

/**
 * The parsed arguments when they are valid, or undefined. Zod's validate stops at the first
 * problem it cannot continue past and builds no error, so a long list of bad items is not
 * checked item by item into a list of problems (GHSA-mrhx-c7xc-m3w5). A union passes on a
 * branch's continuable problem, and numeric checks, refinements and the unknown-key check go on
 * unless they abort: a check inside a list that should stop it sets { abort: true }, or is put
 * in front of the object, as for the host's file reads.
 */
export function parseIfValid<S extends z.ZodTypeAny>(schema: S, args: unknown): z.output<S> | undefined {
  return schema.validate(args) ? schema.parse(args) : undefined;
}

/** Refuses invalid arguments with the tool's message, without listing their problems. */
export function validateInput(schema: z.ZodTypeAny, message: ValidationMessage, args: unknown): void {
  if (!schema.validate(args)) {
    throw new InvalidArgumentsError(typeof message === 'string' ? message : message(args));
  }
}
