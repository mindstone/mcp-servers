import { CreateXeroTool } from "../../helpers/create-xero-tool.js";
import { contactTotalsParams, runContactTotals } from "../../helpers/contact-totals-tool.js";

const SummariseSalesByCustomerTool = CreateXeroTool(
  "summarise-sales-by-customer",
  `Total what each customer was invoiced or paid over a date range, ranked by amount, in one call.
Use it for questions like "top customers by revenue", "how much did X buy this year", "who are our biggest clients".
It reads every approved or paid sales invoice, every receive-money bank transaction (money in not entered as an invoice) and every customer credit note in the range, and totals their line amounts without tax, in the base currency, by customer and by account. Payments against invoices are not counted again.

To narrow to a kind of income, first call list-accounts and pass the matching revenue account codes as accountCodes.
Prefer this over paging list-invoices by hand for any total or ranking. For what customers still owe, use list-invoices with type ACCREC and status AUTHORISED.`,
  contactTotalsParams("sales"),
  async (args) => runContactTotals("sales", args),
);

export default SummariseSalesByCustomerTool;
