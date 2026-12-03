import { z } from "zod";

import {
  ContactTotals,
  TOTALS_MAX_PAGES,
  TOTALS_PAGE_SIZE,
  TotalsDirection,
  summariseXeroTotals,
} from "../handlers/summarise-xero-totals.handler.js";
import { xeroDateParam } from "./xero-date-where.js";

const WORDS: Record<
  TotalsDirection,
  { title: string; contacts: string; invoices: string; bank: string; credits: string; none: string }
> = {
  spend: {
    title: "Spend by supplier",
    contacts: "suppliers",
    invoices: "approved or paid bills",
    bank: "spend-money bank transactions",
    credits: "supplier credit notes",
    none: "No spend found.",
  },
  sales: {
    title: "Sales by customer",
    contacts: "customers",
    invoices: "approved or paid sales invoices",
    bank: "receive-money bank transactions",
    credits: "customer credit notes",
    none: "No sales found.",
  },
};

function money(amount: number): string {
  return amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function accountLabel(code: string, names: Map<string, string>): string {
  const name = names.get(code);
  return name ? `${code} ${name}` : code;
}

function topAccounts(
  byAccount: Map<string, number>,
  names: Map<string, string>,
  limit: number,
): string {
  return [...byAccount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([code, amount]) => `${accountLabel(code, names)}: ${money(amount)}`)
    .join("; ");
}

export function formatContactTotals(
  summary: ContactTotals,
  request: {
    direction: TotalsDirection;
    dateFrom: string;
    dateTo: string;
    accountCodes?: string[];
    top: number;
  },
): string[] {
  const words = WORDS[request.direction];
  const currency = summary.baseCurrency ?? "the organisation's base currency";
  const scope = request.accountCodes?.length
    ? `accounts ${request.accountCodes.map((code) => accountLabel(code, summary.accountNames)).join(", ")}`
    : "all accounts";
  const shown = summary.contacts.slice(0, request.top);

  const header = [
    `${words.title}, ${request.dateFrom} to ${request.dateTo}, ${scope}.`,
    `Amounts exclude tax and are in ${currency}. Counted: ${summary.counted.invoices} ${words.invoices}, ` +
      `${summary.counted.bankTransactions} ${words.bank}, minus ${summary.counted.creditNotes} ${words.credits}. ` +
      "Payments against invoices are not counted again.",
    `Total: ${money(summary.total)} across ${summary.contacts.length} ${words.contacts}` +
      (summary.contacts.length > shown.length ? ` (top ${shown.length} shown).` : "."),
  ];
  if (!request.accountCodes?.length && summary.byAccount.size > 0) {
    header.push(`Largest accounts: ${topAccounts(summary.byAccount, summary.accountNames, 10)}.`);
  }
  if (summary.documentsWithoutLineItems > 0) {
    header.push(
      `${summary.documentsWithoutLineItems} documents came without line items; their subtotal is counted under "(no account code)".`,
    );
  }
  if (summary.truncated.length > 0) {
    header.push(
      `May be incomplete: reading ${summary.truncated.join(" and ")} stopped after ${(TOTALS_MAX_PAGES * TOTALS_PAGE_SIZE).toLocaleString("en-US")} documents each. Use a shorter date range for a complete total.`,
    );
  }

  const rows = shown.map(
    (contact, index) =>
      `${index + 1}. ${contact.name}: ${money(contact.total)} from ${contact.documents} documents` +
      (contact.contactId ? ` (contact ${contact.contactId})` : "") +
      ` — ${topAccounts(contact.byAccount, summary.accountNames, 3)}`,
  );

  return [header.join("\n"), ...(rows.length ? [rows.join("\n")] : [words.none])];
}

/** The parameters both totals tools take. */
export function contactTotalsParams(direction: TotalsDirection) {
  const kind = direction === "spend" ? "expense" : "revenue";
  return {
    dateFrom: xeroDateParam.describe("Start of the period, inclusive (YYYY-MM-DD)"),
    dateTo: xeroDateParam.describe("End of the period, inclusive (YYYY-MM-DD)"),
    accountCodes: z
      .array(z.string().min(1))
      .optional()
      .describe(`Count only lines coded to these ${kind} account codes (from list-accounts). Omit for all accounts.`),
    top: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe(`How many ${WORDS[direction].contacts} to list (default 25). The total always covers every one.`),
  };
}

/** Runs one totals tool: reads Xero, then formats the ranking. */
export async function runContactTotals(
  direction: TotalsDirection,
  args: { dateFrom: string; dateTo: string; accountCodes?: string[]; top?: number },
) {
  const { dateFrom, dateTo, accountCodes, top } = args;
  const response = await summariseXeroTotals({ direction, dateFrom, dateTo, accountCodes });
  if (response.error !== null) {
    const what = direction === "spend" ? "spend" : "sales";
    return {
      content: [{ type: "text" as const, text: `Error summarising ${what}: ${response.error}` }],
      isError: true,
    };
  }
  return {
    content: formatContactTotals(response.result, {
      direction,
      dateFrom,
      dateTo,
      accountCodes,
      top: top ?? 25,
    }).map((text) => ({ type: "text" as const, text })),
  };
}
