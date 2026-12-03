import { BankTransaction, CreditNote, Invoice, LineItem } from "xero-node";

import { xeroClient } from "../clients/xero-client.js";
import { formatError } from "../helpers/format-error.js";
import { getClientHeaders } from "../helpers/get-client-headers.js";
import { xeroDateRangeWhere } from "../helpers/xero-date-where.js";
import { XeroClientResponse } from "../types/tool-response.js";

/** Xero's largest page for invoices, bank transactions and credit notes. */
export const TOTALS_PAGE_SIZE = 1000;

/**
 * Stop reading one kind of document after this many pages (50,000 documents),
 * so a very long period cannot use up the organisation's daily Xero call
 * allowance (5,000). The result says so when it stops early.
 */
export const TOTALS_MAX_PAGES = 50;

/**
 * Which side of the books to total: money out to suppliers, or money in from
 * customers. Each reads the same three kinds of document, of its own type.
 */
export type TotalsDirection = "spend" | "sales";

const DOCUMENT_TYPES: Record<TotalsDirection, { invoice: string; bank: string; credit: string }> = {
  spend: { invoice: "ACCPAY", bank: "SPEND", credit: "ACCPAYCREDIT" },
  sales: { invoice: "ACCREC", bank: "RECEIVE", credit: "ACCRECCREDIT" },
};

export interface TotalsRequest {
  direction: TotalsDirection;
  dateFrom: string;
  dateTo: string;
  accountCodes?: string[];
}

export interface ContactTotal {
  contactId: string | null;
  name: string;
  total: number;
  documents: number;
  byAccount: Map<string, number>;
}

export interface ContactTotals {
  baseCurrency: string | null;
  contacts: ContactTotal[];
  total: number;
  byAccount: Map<string, number>;
  accountNames: Map<string, string>;
  counted: { invoices: number; bankTransactions: number; creditNotes: number };
  documentsWithoutLineItems: number;
  /** Kinds of document whose reading stopped at TOTALS_MAX_PAGES. */
  truncated: string[];
}

interface TotalledDocument {
  contactId: string | null;
  contactName: string | null;
  lineAmountTypes?: unknown;
  currencyRate?: number;
  subTotal?: number;
  lineItems?: LineItem[];
}

async function readAllPages<T>(
  kind: string,
  fetchPage: (page: number) => Promise<T[]>,
  truncated: string[],
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= TOTALS_MAX_PAGES; page++) {
    const rows = await fetchPage(page);
    all.push(...rows);
    if (rows.length < TOTALS_PAGE_SIZE) return all;
  }
  truncated.push(kind);
  return all;
}

/** A line's amount without tax, in the document's own currency. */
function lineNet(line: LineItem, lineAmountTypes: unknown): number {
  const amount = line.lineAmount ?? 0;
  return String(lineAmountTypes) === "Inclusive"
    ? amount - (line.taxAmount ?? 0)
    : amount;
}

/**
 * Xero's currency rate is units of the document's currency per one unit of
 * the base currency, so a base amount is the document amount divided by it.
 */
function toBase(amount: number, currencyRate: number | undefined): number {
  return currencyRate && currencyRate > 0 ? amount / currencyRate : amount;
}

function addTo(map: Map<string, number>, key: string, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount);
}

/** No account code on a line, or no line items on a document. */
export const NO_ACCOUNT = "(no account code)";

export function totalByContact(
  documents: Array<{ doc: TotalledDocument; sign: 1 | -1 }>,
  accountCodes: string[] | undefined,
): Pick<ContactTotals, "contacts" | "total" | "byAccount" | "documentsWithoutLineItems"> {
  const wanted = accountCodes?.length ? new Set(accountCodes) : null;
  const contacts = new Map<string, ContactTotal>();
  const byAccount = new Map<string, number>();
  let total = 0;
  let documentsWithoutLineItems = 0;

  for (const { doc, sign } of documents) {
    const lines: Array<{ account: string; net: number }> = doc.lineItems?.length
      ? doc.lineItems.map((line) => ({
          account: line.accountCode || NO_ACCOUNT,
          net: lineNet(line, doc.lineAmountTypes),
        }))
      : [{ account: NO_ACCOUNT, net: doc.subTotal ?? 0 }];
    if (!doc.lineItems?.length) documentsWithoutLineItems++;

    const counted = lines.filter((line) => !wanted || wanted.has(line.account));
    if (counted.length === 0) continue;

    const key = doc.contactId ?? `name:${doc.contactName ?? ""}`;
    const contact =
      contacts.get(key) ??
      {
        contactId: doc.contactId,
        name: doc.contactName || "(no contact named)",
        total: 0,
        documents: 0,
        byAccount: new Map<string, number>(),
      };
    contact.documents++;
    for (const line of counted) {
      const amount = sign * toBase(line.net, doc.currencyRate);
      contact.total += amount;
      total += amount;
      addTo(contact.byAccount, line.account, amount);
      addTo(byAccount, line.account, amount);
    }
    contacts.set(key, contact);
  }

  return {
    contacts: [...contacts.values()].sort((a, b) => b.total - a.total),
    total,
    byAccount,
    documentsWithoutLineItems,
  };
}

function fromInvoice(invoice: Invoice): TotalledDocument {
  return {
    contactId: invoice.contact?.contactID ?? null,
    contactName: invoice.contact?.name ?? null,
    lineAmountTypes: invoice.lineAmountTypes,
    currencyRate: invoice.currencyRate,
    subTotal: invoice.subTotal,
    lineItems: invoice.lineItems,
  };
}

function fromBankTransaction(transaction: BankTransaction): TotalledDocument {
  return {
    contactId: transaction.contact?.contactID ?? null,
    contactName: transaction.contact?.name ?? null,
    lineAmountTypes: transaction.lineAmountTypes,
    currencyRate: transaction.currencyRate,
    subTotal: transaction.subTotal,
    lineItems: transaction.lineItems,
  };
}

function fromCreditNote(creditNote: CreditNote): TotalledDocument {
  return {
    contactId: creditNote.contact?.contactID ?? null,
    contactName: creditNote.contact?.name ?? null,
    lineAmountTypes: creditNote.lineAmountTypes,
    currencyRate: creditNote.currencyRate,
    subTotal: creditNote.subTotal,
    lineItems: creditNote.lineItems,
  };
}

async function getTotals(request: TotalsRequest): Promise<ContactTotals> {
  await xeroClient.authenticate();
  const tenantId = xeroClient.tenantId;
  const dates = xeroDateRangeWhere(request.dateFrom, request.dateTo);
  const types = DOCUMENT_TYPES[request.direction];
  const truncated: string[] = [];

  const [organisations, accounts, invoices, bankTransactions, creditNotes] = await Promise.all([
    xeroClient.accountingApi.getOrganisations(tenantId, getClientHeaders()),
    xeroClient.accountingApi.getAccounts(
      tenantId,
      undefined, // ifModifiedSince
      undefined, // where
      undefined, // order
      getClientHeaders(),
    ),
    readAllPages(
      request.direction === "spend" ? "bills" : "sales invoices",
      async (page) =>
        (
          await xeroClient.accountingApi.getInvoices(
            tenantId,
            undefined, // ifModifiedSince
            [`Type=="${types.invoice}"`, ...dates].join("&&"), // where
            "Date ASC", // order
            undefined, // iDs
            undefined, // invoiceNumbers
            undefined, // contactIDs
            ["AUTHORISED", "PAID"], // statuses
            page,
            false, // includeArchived
            false, // createdByMyApp
            undefined, // unitdp
            false, // summaryOnly: line items are needed
            TOTALS_PAGE_SIZE, // pageSize
            undefined, // searchTerm
            getClientHeaders(),
          )
        ).body.invoices ?? [],
      truncated,
    ),
    readAllPages(
      request.direction === "spend" ? "spend-money transactions" : "receive-money transactions",
      async (page) =>
        (
          await xeroClient.accountingApi.getBankTransactions(
            tenantId,
            undefined, // ifModifiedSince
            [`Type=="${types.bank}"`, `Status=="AUTHORISED"`, ...dates].join("&&"), // where
            "Date ASC", // order
            page,
            undefined, // unitdp
            TOTALS_PAGE_SIZE, // pageSize
            getClientHeaders(),
          )
        ).body.bankTransactions ?? [],
      truncated,
    ),
    readAllPages(
      request.direction === "spend" ? "supplier credit notes" : "customer credit notes",
      async (page) =>
        (
          await xeroClient.accountingApi.getCreditNotes(
            tenantId,
            undefined, // ifModifiedSince
            [
              `Type=="${types.credit}"`,
              `(Status=="AUTHORISED"||Status=="PAID")`,
              ...dates,
            ].join("&&"), // where
            "Date ASC", // order
            page,
            undefined, // unitdp
            TOTALS_PAGE_SIZE, // pageSize
            getClientHeaders(),
          )
        ).body.creditNotes ?? [],
      truncated,
    ),
  ]);

  const summary = totalByContact(
    [
      ...invoices.map((invoice) => ({ doc: fromInvoice(invoice), sign: 1 as const })),
      ...bankTransactions.map((t) => ({ doc: fromBankTransaction(t), sign: 1 as const })),
      ...creditNotes.map((c) => ({ doc: fromCreditNote(c), sign: -1 as const })),
    ],
    request.accountCodes,
  );

  const accountNames = new Map<string, string>();
  for (const account of accounts.body.accounts ?? []) {
    if (account.code && account.name) accountNames.set(account.code, account.name);
  }
  const baseCurrency = organisations.body.organisations?.[0]?.baseCurrency;

  return {
    ...summary,
    baseCurrency: baseCurrency ? String(baseCurrency) : null,
    accountNames,
    counted: {
      invoices: invoices.length,
      bankTransactions: bankTransactions.length,
      creditNotes: creditNotes.length,
    },
    truncated,
  };
}

/** Total spend by supplier, or sales by customer, and by account over a date range, in one call. */
export async function summariseXeroTotals(
  request: TotalsRequest,
): Promise<XeroClientResponse<ContactTotals>> {
  try {
    return { result: await getTotals(request), isError: false, error: null };
  } catch (error) {
    return { result: null, isError: true, error: formatError(error) };
  }
}
