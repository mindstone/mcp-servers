import { xeroClient } from "../clients/xero-client.js";
import { BankTransaction } from "xero-node";
import { getClientHeaders } from "../helpers/get-client-headers.js";
import { XeroClientResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";
import { joinWhere, xeroDateRangeWhere } from "../helpers/xero-date-where.js";

export interface BankTransactionFilters {
  page?: number;
  pageSize?: number;
  bankAccountId?: string;
  type?: string;
  dateFrom?: string;
  dateTo?: string;
}

async function getBankTransactions(
  filters: BankTransactionFilters,
): Promise<BankTransaction[]> {
  await xeroClient.authenticate();

  const where = joinWhere([
    filters.bankAccountId
      ? `BankAccount.AccountID=guid("${filters.bankAccountId}")`
      : undefined,
    filters.type ? `Type=="${filters.type}"` : undefined,
    ...xeroDateRangeWhere(filters.dateFrom, filters.dateTo),
  ]);

  const response = await xeroClient.accountingApi.getBankTransactions(
    xeroClient.tenantId,
    undefined, // ifModifiedSince
    where, // where
    "Date DESC", // order
    filters.page ?? 1, // page
    undefined, // unitdp
    filters.pageSize ?? 100, // pageSize
    getClientHeaders(),
  );

  return response.body.bankTransactions ?? [];
}

export async function listXeroBankTransactions(
  filters: BankTransactionFilters,
): Promise<XeroClientResponse<BankTransaction[]>> {
  try {
    return {
      result: await getBankTransactions(filters),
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
