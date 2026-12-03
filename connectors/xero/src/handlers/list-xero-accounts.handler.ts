import { xeroClient } from "../clients/xero-client.js";
import { XeroClientResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";
import { Account } from "xero-node";
import { getClientHeaders } from "../helpers/get-client-headers.js";

export type AccountClass = "ASSET" | "EQUITY" | "EXPENSE" | "LIABILITY" | "REVENUE";

async function listAccounts(accountClass?: AccountClass): Promise<Account[]> {
  await xeroClient.authenticate();

  const response = await xeroClient.accountingApi.getAccounts(
    xeroClient.tenantId,
    undefined, // ifModifiedSince
    accountClass ? `Class=="${accountClass}"` : undefined, // where
    undefined, // order
    getClientHeaders(),
  );

  const accounts = response.body.accounts ?? [];
  return accounts;
}

/**
 * List the chart of accounts from Xero, or only one class of it
 */
export async function listXeroAccounts(accountClass?: AccountClass): Promise<
  XeroClientResponse<Account[]>
> {
  try {
    const accounts = await listAccounts(accountClass);

    return {
      result: accounts,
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
