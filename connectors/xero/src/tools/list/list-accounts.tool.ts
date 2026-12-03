import { z } from "zod";
import { listXeroAccounts } from "../../handlers/list-xero-accounts.handler.js";
import { CreateXeroTool } from "../../helpers/create-xero-tool.js";

const ListAccountsTool = CreateXeroTool(
  "list-accounts",
  `Lists the chart of accounts in Xero: each account's code, name, class and type.
  Use it to find the account codes for a kind of income or cost (e.g. software, travel) before summarising spend, to see which accounts are bank accounts, or to pick account codes for a new invoice.`,
  {
    accountClass: z.enum(["ASSET", "EQUITY", "EXPENSE", "LIABILITY", "REVENUE"]).optional()
      .describe("Only accounts of this class, e.g. EXPENSE for cost accounts. Leave out for all."),
  },
  async ({ accountClass }) => {
    const response = await listXeroAccounts(accountClass);
    if (response.error !== null) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error listing accounts: ${response.error}`,
          },
        ],
        isError: true,
      };
    }

    const accounts = response.result;

    return {
      content: [
        {
          type: "text" as const,
          text: `Found ${accounts?.length || 0} accounts:`,
        },
        ...(accounts?.map((account) => ({
          type: "text" as const,
          text: [
            `Account: ${account.name || "Unnamed"}`,
            `Code: ${account.code || "No code"}`,
            `ID: ${account.accountID || "No ID"}`,
            `Class: ${account._class || "Unknown class"}`,
            `Type: ${account.type || "Unknown type"}`,
            account.bankAccountType ? `Bank Account Type: ${account.bankAccountType}` : null,
            `Status: ${account.status || "Unknown status"}`,
            account.description ? `Description: ${account.description}` : null,
            account.taxType ? `Tax Type: ${account.taxType}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        })) || []),
      ],
    };
  },
);

export default ListAccountsTool;
