import { LineItem } from "xero-node";

/** One line item on one line: what it is, how much, and where it is coded. */
export const formatLineItem = (lineItem: LineItem): string =>
  [
    lineItem.description ? `${lineItem.description}` : "(no description)",
    lineItem.itemCode ? `item ${lineItem.itemCode}` : null,
    lineItem.quantity !== undefined && lineItem.unitAmount !== undefined
      ? `${lineItem.quantity} x ${lineItem.unitAmount}`
      : null,
    lineItem.lineAmount !== undefined ? `amount ${lineItem.lineAmount}` : null,
    lineItem.taxAmount ? `tax ${lineItem.taxAmount}` : null,
    lineItem.accountCode ? `account ${lineItem.accountCode}` : null,
    lineItem.tracking?.length
      ? `tracking ${lineItem.tracking.map((t) => `${t.name}: ${t.option}`).join(", ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" | ");

/** A document's line items, one per row; null when it has none. */
export const formatLineItems = (lineItems?: LineItem[]): string | null =>
  lineItems?.length
    ? `Line Items:\n${lineItems.map((line) => `- ${formatLineItem(line)}`).join("\n")}`
    : null;
