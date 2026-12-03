import { z } from "zod";
import { listXeroCreditNotes } from "../../handlers/list-xero-credit-notes.handler.js";
import { CreateXeroTool } from "../../helpers/create-xero-tool.js";
import { formatLineItems } from "../../helpers/format-line-item.js";
import { pageNote } from "../../helpers/page-note.js";
import { xeroDateParam } from "../../helpers/xero-date-where.js";

const ListCreditNotesTool = CreateXeroTool(
  "list-credit-notes",
  `List credit notes in Xero, newest first, with their line items and account codes.

FILTERING: Use type for a direction (ACCPAYCREDIT = credit from a supplier, ACCRECCREDIT = credit given to a customer), dateFrom/dateTo (YYYY-MM-DD) for a period, and contactId for one contact.
PAGINATION: Up to pageSize results per page (default 100, max 1000). If results equal pageSize, call again with page+1 and the same filters.
TOTALS: For spend by supplier over a period, use summarise-spend-by-supplier, which already subtracts supplier credit notes.

COMMON MISTAKES:
- Only use the params listed above. Do not invent additional filter or sort params.
- There is no "search", "query", "filter", "sortBy", "limit", or "offset" param.`,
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
    contactId: z
      .string()
      .uuid()
      .optional()
      .describe("Only this contact's credit notes (its contact ID)"),
    type: z
      .enum(["ACCPAYCREDIT", "ACCRECCREDIT"])
      .optional()
      .describe("ACCPAYCREDIT = from a supplier, ACCRECCREDIT = to a customer"),
    dateFrom: xeroDateParam
      .optional()
      .describe("Only credit notes dated on or after this date (YYYY-MM-DD)"),
    dateTo: xeroDateParam
      .optional()
      .describe("Only credit notes dated on or before this date (YYYY-MM-DD)"),
  },
  async ({ page, pageSize, contactId, type, dateFrom, dateTo }) => {
    const response = await listXeroCreditNotes({
      page,
      pageSize,
      contactId,
      type,
      dateFrom,
      dateTo,
    });
    if (response.error !== null) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error listing credit notes: ${response.error}`,
          },
        ],
        isError: true,
      };
    }

    const creditNotes = response.result;

    return {
      content: [
        {
          type: "text" as const,
          text: pageNote(creditNotes?.length ?? 0, pageSize ?? 100, "credit notes"),
        },
        ...(creditNotes?.map((creditNote) => ({
          type: "text" as const,
          text: [
            `Credit Note ID: ${creditNote.creditNoteID}`,
            `Credit Note Number: ${creditNote.creditNoteNumber}`,
            creditNote.reference ? `Reference: ${creditNote.reference}` : null,
            `Type: ${creditNote.type || "Unknown"}`,
            `Status: ${creditNote.status || "Unknown"}`,
            creditNote.contact
              ? `Contact: ${creditNote.contact.name} (${creditNote.contact.contactID})`
              : null,
            creditNote.date ? `Date: ${creditNote.date}` : null,
            creditNote.lineAmountTypes
              ? `Line Amount Types: ${creditNote.lineAmountTypes}`
              : null,
            creditNote.subTotal ? `Sub Total: ${creditNote.subTotal}` : null,
            creditNote.totalTax ? `Total Tax: ${creditNote.totalTax}` : null,
            `Total: ${creditNote.total || 0}`,
            creditNote.currencyCode
              ? `Currency: ${creditNote.currencyCode}`
              : null,
            creditNote.currencyRate
              ? `Currency Rate: ${creditNote.currencyRate}`
              : null,
            creditNote.updatedDateUTC
              ? `Last Updated: ${creditNote.updatedDateUTC}`
              : null,
            formatLineItems(creditNote.lineItems),
          ]
            .filter(Boolean)
            .join("\n"),
        })) || []),
      ],
    };
  },
);

export default ListCreditNotesTool;
