import { beforeEach, describe, expect, it, vi } from "vitest";

// The list tools must let the AI ask for one period and one direction, in
// pages big enough to read a year, and show where each line is coded.
// All data here is made up.

const mockAuthenticate = vi.fn();
const mockGetBankTransactions = vi.fn();
const mockGetCreditNotes = vi.fn();
const mockGetInvoices = vi.fn();
const mockGetItems = vi.fn();

async function importTool(path: string) {
  vi.resetModules();
  vi.doMock("../src/clients/xero-client.js", () => ({
    xeroClient: {
      tenantId: "tenant-1",
      authenticate: mockAuthenticate,
      accountingApi: {
        getBankTransactions: mockGetBankTransactions,
        getCreditNotes: mockGetCreditNotes,
        getInvoices: mockGetInvoices,
        getItems: mockGetItems,
      },
    },
  }));
  return (await import(path)).default;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

const line = { description: "Team plan", lineAmount: 40, taxAmount: 8, accountCode: "485" };

describe("Xero list filters", () => {
  beforeEach(() => {
    for (const mock of [mockAuthenticate, mockGetBankTransactions, mockGetCreditNotes, mockGetInvoices, mockGetItems]) {
      mock.mockReset();
    }
  });

  it("list-bank-transactions filters by type and dates and shows line items", async () => {
    const tool = await importTool("../src/tools/list/list-bank-transactions.tool.js");
    mockGetBankTransactions.mockResolvedValue({
      body: {
        bankTransactions: [
          {
            bankTransactionID: "bt-1",
            type: "SPEND",
            bankAccount: { name: "Company card", accountID: "acc-1" },
            contact: { name: "Cloudly", contactID: "c-1" },
            currencyRate: 1.25,
            lineItems: [line],
          },
        ],
      },
    });

    const result = await tool().handler(
      { type: "SPEND", dateFrom: "2026-01-01", dateTo: "2026-03-31", pageSize: 500, page: 2 },
      {} as never,
    );

    const call = mockGetBankTransactions.mock.calls[0]!;
    expect(call[2]).toBe('Type=="SPEND"&&Date>=DateTime(2026,1,1)&&Date<=DateTime(2026,3,31)');
    expect(call[4]).toBe(2);
    expect(call[6]).toBe(500);
    const text = textOf(result);
    expect(text).toContain("Type: SPEND");
    expect(text).toContain("Currency Rate: 1.25");
    expect(text).toContain("- Team plan | amount 40 | tax 8 | account 485");
  });

  it("list-bank-transactions defaults to 100 a page and says when the page is full", async () => {
    const tool = await importTool("../src/tools/list/list-bank-transactions.tool.js");
    mockGetBankTransactions.mockResolvedValue({
      body: {
        bankTransactions: Array.from({ length: 100 }, (_, i) => ({
          bankTransactionID: `bt-${i}`,
          bankAccount: { name: "Company card", accountID: "acc-1" },
        })),
      },
    });

    const result = await tool().handler({}, {} as never);

    const call = mockGetBankTransactions.mock.calls[0]!;
    expect(call[2]).toBeUndefined();
    expect(call[4]).toBe(1);
    expect(call[6]).toBe(100);
    expect(textOf(result)).toContain("there may be more");
  });

  it("list-credit-notes filters by type and dates and shows line items", async () => {
    const tool = await importTool("../src/tools/list/list-credit-notes.tool.js");
    mockGetCreditNotes.mockResolvedValue({
      body: { creditNotes: [{ creditNoteID: "cn-1", type: "ACCPAYCREDIT", lineItems: [line] }] },
    });

    const result = await tool().handler(
      { type: "ACCPAYCREDIT", dateFrom: "2026-01-01", pageSize: 1000 },
      {} as never,
    );

    const call = mockGetCreditNotes.mock.calls[0]!;
    expect(call[2]).toBe('Type=="ACCPAYCREDIT"&&Date>=DateTime(2026,1,1)');
    expect(call[6]).toBe(1000);
    expect(textOf(result)).toContain("account 485");
  });

  it("list-invoices returns line items without needing invoice numbers, up to 1000 a page", async () => {
    const tool = await importTool("../src/tools/list/list-invoices.tool.js");
    mockGetInvoices.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-1", type: "ACCPAY", lineItems: [line] }] },
    });

    const result = await tool().handler({ type: "ACCPAY", pageSize: 1000 }, {} as never);

    expect(mockGetInvoices.mock.calls[0]![13]).toBe(1000);
    expect(textOf(result)).toContain("- Team plan | amount 40 | tax 8 | account 485");
  });

  it("list-invoices lists overdue invoices with a due-date filter", async () => {
    const tool = await importTool("../src/tools/list/list-invoices.tool.js");
    mockGetInvoices.mockResolvedValue({ body: { invoices: [] } });

    await tool().handler({ type: "ACCREC", status: "AUTHORISED", dueBefore: "2026-06-30" }, {} as never);

    const args = mockGetInvoices.mock.calls[0]!;
    expect(args[2]).toBe('Type=="ACCREC"&&DueDate<DateTime(2026,6,30)');
    expect(args[7]).toEqual(["AUTHORISED"]);
  });

  it("list-items takes no page and never sends one as a decimal-places setting (FOX-12210)", async () => {
    const tool = await importTool("../src/tools/list/list-items.tool.js");
    mockGetItems.mockResolvedValue({ body: { items: [{ itemID: "i-1", name: "Widget", code: "W1" }] } });

    const result = await tool().handler({}, {} as never);

    const call = mockGetItems.mock.calls[0]!;
    expect(call[4]).toBeUndefined(); // unitdp
    expect(textOf(result)).toContain("Item: Widget");
  });
});
