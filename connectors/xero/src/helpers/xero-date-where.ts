import { z } from "zod";

/** A YYYY-MM-DD date, as every Xero list tool takes it. */
export const xeroDateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format");

/** A YYYY-MM-DD date as a Xero `where` DateTime, rebuilt from its numbers. */
export function xeroDateTime(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return `DateTime(${year},${month},${day})`;
}

/**
 * Xero `where` clauses for a date range, inclusive at both ends. Each date is
 * rebuilt from its numbers, so nothing but digits reaches the clause.
 */
export function xeroDateRangeWhere(dateFrom?: string, dateTo?: string): string[] {
  const clauses: string[] = [];
  if (dateFrom) clauses.push(`Date>=${xeroDateTime(dateFrom)}`);
  if (dateTo) clauses.push(`Date<=${xeroDateTime(dateTo)}`);
  return clauses;
}

/** Join `where` clauses with AND; undefined when there are none. */
export function joinWhere(clauses: Array<string | undefined>): string | undefined {
  const present = clauses.filter((clause): clause is string => !!clause);
  return present.length > 0 ? present.join("&&") : undefined;
}
