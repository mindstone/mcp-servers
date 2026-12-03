import { z } from "zod";
import { listXeroProfitAndLoss } from "../../handlers/list-xero-profit-and-loss.handler.js";
import { CreateXeroTool } from "../../helpers/create-xero-tool.js";
import { formatReport } from "../../helpers/format-report.js";

const ListProfitAndLossTool = CreateXeroTool(
  "list-profit-and-loss",
  `Profit and loss (income statement) from Xero: income, costs and profit by account, for one period or several side by side.
  This is the quickest way to answer "how much did we spend on X", "what did we earn", or a month-by-month trend: one call covers up to 12 periods.
  Month by month: fromDate and toDate are one whole month, periods the number of earlier months, timeframe MONTH; Xero adds the earlier months as extra columns, newest first.
  Xero cuts each earlier month to the length of that first month, so a 30-day November drops 31 October. Base the call on the latest month with 31 days (e.g. 2026-10-01 to 2026-10-31, periods 11), then ask for any later month in its own call.
  The report's first lines name the period it covers. Amounts exclude tax.`,
  {
    fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format").optional()
      .describe("Start of the (latest) period, YYYY-MM-DD. Defaults to the start of the current month."),
    toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format").optional()
      .describe("End of the (latest) period, YYYY-MM-DD. Defaults to the end of the current month."),
    periods: z.number().int().min(1).max(11).optional()
      .describe("How many earlier periods to add as columns for comparison (1-11). Leave out for the one period only."),
    timeframe: z.enum(["MONTH", "QUARTER", "YEAR"]).optional()
      .describe("Length of each earlier period when periods is set. Defaults to MONTH."),
    trackingCategoryID: z.string().optional()
      .describe("Split the columns by this tracking category (e.g. department or project); from list-tracking-categories."),
    trackingOptionID: z.string().optional()
      .describe("Show only this option of the tracking category (needs trackingCategoryID)."),
    standardLayout: z.boolean().optional().describe("Use Xero's standard layout rather than the organisation's custom one."),
    paymentsOnly: z.boolean().optional()
      .describe("Cash basis: count only what has been paid or received, rather than invoices and bills when issued."),
  },
  async (args) => {
    const response = await listXeroProfitAndLoss(
      args?.fromDate,
      args?.toDate,
      args?.periods,
      args?.timeframe,
      args?.trackingCategoryID,
      args?.trackingOptionID,
      args?.standardLayout,
      args?.paymentsOnly,
    );

    if (response.error !== null) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error listing profit and loss report: ${response.error}`,
          },
        ],
        isError: true,
      };
    }

    const profitAndLossReport = response.result;

    return {
      content: [
        { type: "text" as const, text: formatReport(profitAndLossReport) },
      ],
    };
  },
);

export default ListProfitAndLossTool; 