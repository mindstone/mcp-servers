import { xeroClient } from "../clients/xero-client.js";
import { XeroClientResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";
import { CreditNote } from "xero-node";
import { getClientHeaders } from "../helpers/get-client-headers.js";
import { joinWhere, xeroDateRangeWhere } from "../helpers/xero-date-where.js";

export interface CreditNoteFilters {
  page?: number;
  pageSize?: number;
  contactId?: string;
  type?: string;
  dateFrom?: string;
  dateTo?: string;
}

async function getCreditNotes(filters: CreditNoteFilters): Promise<CreditNote[]> {
  await xeroClient.authenticate();

  const where = joinWhere([
    filters.contactId ? `Contact.ContactID=guid("${filters.contactId}")` : undefined,
    filters.type ? `Type=="${filters.type}"` : undefined,
    ...xeroDateRangeWhere(filters.dateFrom, filters.dateTo),
  ]);

  const response = await xeroClient.accountingApi.getCreditNotes(
    xeroClient.tenantId,
    undefined, // ifModifiedSince
    where, // where
    "Date DESC", // order
    filters.page ?? 1, // page
    undefined, // unitdp
    filters.pageSize ?? 100, // pageSize
    getClientHeaders(),
  );

  return response.body.creditNotes ?? [];
}

/**
 * List credit notes from Xero
 */
export async function listXeroCreditNotes(
  filters: CreditNoteFilters,
): Promise<XeroClientResponse<CreditNote[]>> {
  try {
    return {
      result: await getCreditNotes(filters),
      isError: false,
      error: null,
    };
  } catch (error) {
    return {
      result: null,
      isError: true,
      error: formatError(error),
    };
  }
}
