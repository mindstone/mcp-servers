import { CreateXeroTool } from "../../helpers/create-xero-tool.js";
import { contactTotalsParams, runContactTotals } from "../../helpers/contact-totals-tool.js";

const SummariseSpendBySupplierTool = CreateXeroTool(
  "summarise-spend-by-supplier",
  `Total what the organisation spent with each supplier over a date range, ranked by amount, in one call.
Use it for questions like "biggest suppliers", "what do we spend on software subscriptions", "top costs this year", "how much did we pay X".
It reads every approved or paid bill, every spend-money bank transaction (card and bank payments not entered as bills) and every supplier credit note in the range, and totals their line amounts without tax, in the base currency, by supplier and by account. Bill payments are not counted again.

To narrow to a kind of cost (software, subscriptions, travel), first call list-accounts and pass the matching expense account codes as accountCodes.
Prefer this over paging list-invoices or list-bank-transactions by hand for any total or ranking.
For totals per account month by month (e.g. travel each month this year), one list-profit-and-loss call with periods is quicker than calling this once per month.`,
  contactTotalsParams("spend"),
  async (args) => runContactTotals("spend", args),
);

export default SummariseSpendBySupplierTool;
