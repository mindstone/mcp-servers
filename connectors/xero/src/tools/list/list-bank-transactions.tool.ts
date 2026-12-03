import { z } from "zod";
import { CreateXeroTool } from "../../helpers/create-xero-tool.js";
import { listXeroBankTransactions } from "../../handlers/list-xero-bank-transactions.handler.js";
import { formatLineItems } from "../../helpers/format-line-item.js";
import { xeroDateParam } from "../../helpers/xero-date-where.js";
import { pageNote } from "../../helpers/page-note.js";

const ListBankTransactionsTool = CreateXeroTool(
  "list-bank-transactions",
  `List bank transactions in Xero (spend money, receive money, overpayments, prepayments and transfers), newest first, with their line items and account codes.

FILTERING: Use dateFrom/dateTo (YYYY-MM-DD) for a period, type for a direction (SPEND = money out, RECEIVE = money in), and bankAccountId for one account (IDs from list-accounts).
PAGINATION: Up to pageSize results per page (default 100, max 1000). If results equal pageSize, call again with page+1 and the same filters.
TOTALS: For spend by supplier or by account over a period, use summarise-spend-by-supplier instead of paging this tool.

COMMON MISTAKES:
- Only use the params listed above. There is no "search", "query", "contact", "sortBy", "limit", or "offset" param.
- Date format is strictly YYYY-MM-DD.`,
  {
    page: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Page number (1-based, default 1)"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Results per page (default 100, max 1000)"),
    bankAccountId: z
      .string()
      .uuid()
      .optional()
      .describe("Only this bank account's transactions (its account ID)"),
    type: z
      .enum([
        "SPEND",
        "RECEIVE",
        "SPEND-OVERPAYMENT",
        "RECEIVE-OVERPAYMENT",
        "SPEND-PREPAYMENT",
        "RECEIVE-PREPAYMENT",
        "SPEND-TRANSFER",
        "RECEIVE-TRANSFER",
      ])
      .optional()
      .describe("SPEND = money out, RECEIVE = money in"),
    dateFrom: xeroDateParam
      .optional()
      .describe("Only transactions on or after this date (YYYY-MM-DD)"),
    dateTo: xeroDateParam
      .optional()
      .describe("Only transactions on or before this date (YYYY-MM-DD)"),
  },
  async ({ page, pageSize, bankAccountId, type, dateFrom, dateTo }) => {
    const response = await listXeroBankTransactions({
      page,
      pageSize,
      bankAccountId,
      type,
      dateFrom,
      dateTo,
    });
    if (response.isError) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error listing bank transactions: ${response.error}`
          }
        ],
        isError: true,
      };
    }

    const bankTransactions = response.result;

    return {
      content: [
        {
          type: "text" as const,
          text: pageNote(bankTransactions?.length ?? 0, pageSize ?? 100, "bank transactions")
        },
        ...(bankTransactions?.map((transaction) => ({
          type: "text" as const,
          text: [
            `Bank Transaction ID: ${transaction.bankTransactionID}`,
            transaction.type ? `Type: ${transaction.type}` : null,
            `Bank Account: ${transaction.bankAccount.name} (${transaction.bankAccount.accountID})`,
            transaction.contact
              ? `Contact: ${transaction.contact.name} (${transaction.contact.contactID})`
              : null,
            transaction.reference ? `Reference: ${transaction.reference}` : null,
            transaction.date ? `Date: ${transaction.date}` : null,
            transaction.subTotal ? `Sub Total: ${transaction.subTotal}` : null,
            transaction.totalTax ? `Total Tax: ${transaction.totalTax}` : null,
            transaction.total ? `Total: ${transaction.total}` : null,
            transaction.isReconciled !== undefined ? (`${transaction.isReconciled ? "Reconciled" : "Unreconciled"}`) : null,
            transaction.currencyCode ? `Currency Code: ${transaction.currencyCode}` : null,
            transaction.currencyRate ? `Currency Rate: ${transaction.currencyRate}` : null,
            `${transaction.status || "Unknown"}`,
            transaction.lineAmountTypes ? `Line Amount Types: ${transaction.lineAmountTypes}` : undefined,
            transaction.hasAttachments !== undefined
              ? (transaction.hasAttachments ? "Has attachments" : "Does not have attachments")
              : null,
            formatLineItems(transaction.lineItems),
          ].filter(Boolean).join("\n")
        })) || [])
      ]
    };
  }
);

export default ListBankTransactionsTool;