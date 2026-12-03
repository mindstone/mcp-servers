import { z } from "zod";
import { listXeroQuotes } from "../../handlers/list-xero-quotes.handler.js";
import { CreateXeroTool } from "../../helpers/create-xero-tool.js";

const ListQuotesTool = CreateXeroTool(
  "list-quotes",
  `List all quotes in Xero. 
  Can filter by contact or quote number.
  Returns up to 100 quotes a page. If 100 come back there may be more: call this tool again with the next page number and the same filters.

COMMON MISTAKES:
- Only use the params listed above. Do not invent additional filter or sort params.
- There is no "search", "query", "filter", "sortBy", "limit", or "offset" param.`,
  {
    page: z.number(),
    contactId: z.string().optional(),
    quoteNumber: z.string().optional(),
  },
  async ({ page, contactId, quoteNumber }) => {
    const response = await listXeroQuotes(page, contactId, quoteNumber);
    if (response.error !== null) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error listing quotes: ${response.error}`,
          },
        ],
        isError: true,
      };
    }

    const quotes = response.result;

    return {
      content: [
        {
          type: "text" as const,
          text: `Found ${quotes?.length || 0} quotes:`,
        },
        ...(quotes?.map((quote) => ({
          type: "text" as const,
          text: [
            `Quote ID: ${quote.quoteID}`,
            `Quote Number: ${quote.quoteNumber}`,
            quote.reference ? `Reference: ${quote.reference}` : null,
            `Status: ${quote.status || "Unknown"}`,
            quote.contact
              ? `Contact: ${quote.contact.name} (${quote.contact.contactID})`
              : null,
            quote.dateString ? `Quote Date: ${quote.dateString}` : null,
            quote.expiryDateString
              ? `Expiry Date: ${quote.expiryDateString}`
              : null,
            quote.title ? `Title: ${quote.title}` : null,
            quote.summary ? `Summary: ${quote.summary}` : null,
            quote.terms ? `Terms: ${quote.terms}` : null,
            quote.lineAmountTypes
              ? `Line Amount Types: ${quote.lineAmountTypes}`
              : null,
            quote.subTotal ? `Sub Total: ${quote.subTotal}` : null,
            quote.totalTax ? `Total Tax: ${quote.totalTax}` : null,
            `Total: ${quote.total || 0}`,
            quote.totalDiscount
              ? `Total Discount: ${quote.totalDiscount}`
              : null,
            quote.currencyCode ? `Currency: ${quote.currencyCode}` : null,
            quote.currencyRate ? `Currency Rate: ${quote.currencyRate}` : null,
            quote.updatedDateUTC
              ? `Last Updated: ${quote.updatedDateUTC}`
              : null,
          ]
            .filter(Boolean)
            .join("\n"),
        })) || []),
      ],
    };
  },
);

export default ListQuotesTool;
