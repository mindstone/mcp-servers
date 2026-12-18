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

export type ValidationMessage = string | ((issues: z.ZodIssue[]) => string);

/** Keeps the legacy error envelope while identifying argument failures for classification. */
export class InvalidArgumentsError extends Error {}

/**
 * Most problems one call's arguments may have before checking stops.
 * Zod 3 keeps every problem it finds, so a long list of bad items could exhaust memory
 * (GHSA-mrhx-c7xc-m3w5). None of these schemas sets its own message, so Zod reports every
 * problem through the error map, which counts them and stops the check past the limit.
 * Items Zod does not check one by one, such as Sheets cells, add nothing.
 */
export const MAX_ARGUMENT_PROBLEMS = 10_000;

export const tooManyProblemsMessage =
  `The arguments have too many problems to check (more than ${MAX_ARGUMENT_PROBLEMS}). Fix the arguments, or split the work into smaller calls.`;

class TooManyProblems extends Error {}

/** safeParse that stops once the arguments have more than MAX_ARGUMENT_PROBLEMS problems. */
export function safeParseBounded<S extends z.ZodTypeAny>(schema: S, args: unknown): z.SafeParseReturnType<unknown, z.output<S>> {
  let problems = 0;
  const errorMap: z.ZodErrorMap = (_issue, ctx) => {
    problems += 1;
    if (problems > MAX_ARGUMENT_PROBLEMS) throw new TooManyProblems();
    return { message: ctx.defaultError };
  };
  try {
    return schema.safeParse(args, { errorMap });
  } catch (error) {
    if (error instanceof TooManyProblems) throw new InvalidArgumentsError(tooManyProblemsMessage);
    throw error;
  }
}

export function validateInput(schema: z.ZodTypeAny, message: ValidationMessage, args: unknown): void {
  const parsed = safeParseBounded(schema, args);
  if (!parsed.success) {
    throw new InvalidArgumentsError(typeof message === 'string' ? message : message(parsed.error.issues));
  }
}
