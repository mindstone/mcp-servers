import { beforeEach, describe, expect, it, vi } from "vitest";

// The question this tool exists for: "what are my biggest software
// subscriptions by cost?" It must be answered in a handful of Xero calls, not
// by paging bills and bank transactions by hand. All data here is made up.

const mockAuthenticate = vi.fn();
const mockGetOrganisations = vi.fn();
const mockGetAccounts = vi.fn();
const mockGetInvoices = vi.fn();
const mockGetBankTransactions = vi.fn();
const mockGetCreditNotes = vi.fn();

const ALL_MOCKS = [
  mockAuthenticate,
  mockGetOrganisations,
  mockGetAccounts,
  mockGetInvoices,
  mockGetBankTransactions,
  mockGetCreditNotes,
];

async function importTool(path = "../src/tools/list/summarise-spend-by-supplier.tool.js") {
  vi.resetModules();
  vi.doMock("../src/clients/xero-client.js", () => ({
    xeroClient: {
      tenantId: "tenant-1",
      authenticate: mockAuthenticate,
      accountingApi: {
        getOrganisations: mockGetOrganisations,
        getAccounts: mockGetAccounts,
        getInvoices: mockGetInvoices,
        getBankTransactions: mockGetBankTransactions,
        getCreditNotes: mockGetCreditNotes,
      },
    },
  }));
  return (await import(path)).default;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

const SOFTWARE = "485";
const TRAVEL = "493";

function bill(contactID: string, name: string, lines: Array<[string, number]>, extra = {}) {
  return {
    type: "ACCPAY",
    contact: { contactID, name },
    lineAmountTypes: "Exclusive",
    lineItems: lines.map(([accountCode, lineAmount]) => ({ accountCode, lineAmount, taxAmount: 0 })),
    ...extra,
  };
}

/** A full first page of small bills, so the tool must read page 2. */
function fullPageOfBills() {
  return Array.from({ length: 1000 }, () => bill("c-notes", "Notely", [[SOFTWARE, 1]]));
}

function totalCalls(): number {
  return [mockGetOrganisations, mockGetAccounts, mockGetInvoices, mockGetBankTransactions, mockGetCreditNotes]
    .reduce((sum, mock) => sum + mock.mock.calls.length, 0);
}

describe("summarise-spend-by-supplier", () => {
  beforeEach(() => {
    for (const mock of ALL_MOCKS) mock.mockReset();
    mockGetOrganisations.mockResolvedValue({ body: { organisations: [{ baseCurrency: "GBP" }] } });
    mockGetAccounts.mockResolvedValue({
      body: {
        accounts: [
          { code: SOFTWARE, name: "Software & Subscriptions" },
          { code: TRAVEL, name: "Travel" },
        ],
      },
    });
  });

  it("ranks software suppliers from bills, card spend and credits in a handful of calls", async () => {
    const tool = await importTool();
    mockGetInvoices.mockImplementation(async (...args: unknown[]) => {
      const page = args[8];
      if (page === 1) return { body: { invoices: fullPageOfBills() } };
      return {
        body: {
          invoices: [
            bill("c-cloud", "Cloudly", [[SOFTWARE, 3000]]),
            // Paid in USD at 1.25 USD per GBP: 1250 USD is 1000 GBP.
            bill("c-design", "Designr", [[SOFTWARE, 1250]], { currencyRate: 1.25 }),
            // Tax-inclusive line: 120 including 20 tax is 100 net.
            {
              ...bill("c-chat", "Chatter", []),
              lineAmountTypes: "Inclusive",
              lineItems: [{ accountCode: SOFTWARE, lineAmount: 120, taxAmount: 20 }],
            },
            bill("c-air", "Airline Co", [[TRAVEL, 9000]]),
          ],
        },
      };
    });
    mockGetBankTransactions.mockResolvedValue({
      body: { bankTransactions: [bill("c-cloud", "Cloudly", [[SOFTWARE, 500]])] },
    });
    mockGetCreditNotes.mockResolvedValue({
      body: { creditNotes: [bill("c-cloud", "Cloudly", [[SOFTWARE, 200]])] },
    });

    const result = await tool().handler(
      { dateFrom: "2026-01-01", dateTo: "2026-12-31", accountCodes: [SOFTWARE] },
      {} as never,
    );
    const text = textOf(result);

    expect(result.isError).toBeFalsy();
    // Organisation, accounts, two pages of bills, one of spend money, one of credits.
    expect(totalCalls()).toBe(6);
    expect(text).toContain("GBP");
    expect(text).toContain("485 Software & Subscriptions");
    expect(text).not.toContain("Airline Co");

    // Each block is wrapped as untrusted content, so a row may follow the
    // envelope's marker on its line.
    const ranked = text.match(/\d+\. [^\n]+/g) ?? [];
    expect(ranked[0]).toMatch(/^1\. Cloudly: 3,300\.00 from 3 documents/);
    expect(ranked[1]).toMatch(/^2\. Notely: 1,000\.00 from 1000 documents/);
    expect(ranked[2]).toMatch(/^3\. Designr: 1,000\.00/);
    expect(ranked[3]).toMatch(/^4\. Chatter: 100\.00/);
    expect(text).toContain("Total: 5,400.00 across 4 suppliers");
  });

  it("asks Xero only for spending documents in the period, at its largest page size", async () => {
    const tool = await importTool();
    mockGetInvoices.mockResolvedValue({ body: { invoices: [] } });
    mockGetBankTransactions.mockResolvedValue({ body: { bankTransactions: [] } });
    mockGetCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });

    const result = await tool().handler({ dateFrom: "2026-04-01", dateTo: "2026-06-30" }, {} as never);

    const dates = "Date>=DateTime(2026,4,1)&&Date<=DateTime(2026,6,30)";
    const invoices = mockGetInvoices.mock.calls[0]!;
    expect(invoices[2]).toBe(`Type=="ACCPAY"&&${dates}`);
    expect(invoices[7]).toEqual(["AUTHORISED", "PAID"]);
    expect(invoices[12]).toBe(false); // summaryOnly: line items needed
    expect(invoices[13]).toBe(1000);
    const bank = mockGetBankTransactions.mock.calls[0]!;
    expect(bank[2]).toBe(`Type=="SPEND"&&Status=="AUTHORISED"&&${dates}`);
    expect(bank[6]).toBe(1000);
    const credits = mockGetCreditNotes.mock.calls[0]!;
    expect(credits[2]).toBe(`Type=="ACCPAYCREDIT"&&(Status=="AUTHORISED"||Status=="PAID")&&${dates}`);
    expect(credits[6]).toBe(1000);
    expect(textOf(result)).toContain("No spend found.");
  });

  it("says plainly when a very long period stops early", async () => {
    const tool = await importTool();
    mockGetInvoices.mockResolvedValue({ body: { invoices: fullPageOfBills() } });
    mockGetBankTransactions.mockResolvedValue({ body: { bankTransactions: [] } });
    mockGetCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });

    const result = await tool().handler({ dateFrom: "2000-01-01", dateTo: "2026-12-31" }, {} as never);

    expect(mockGetInvoices).toHaveBeenCalledTimes(50);
    expect(textOf(result)).toContain("May be incomplete: reading bills stopped after 50,000 documents");
  });

  it("returns Xero's error as a tool error", async () => {
    const tool = await importTool();
    mockGetInvoices.mockRejectedValue(new Error("rate limited"));
    mockGetBankTransactions.mockResolvedValue({ body: { bankTransactions: [] } });
    mockGetCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });

    const result = await tool().handler({ dateFrom: "2026-01-01", dateTo: "2026-01-31" }, {} as never);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Error summarising spend");
  });

  it("ranks customers by sales from the same three kinds of document, of the sales type", async () => {
    const tool = await importTool("../src/tools/list/summarise-sales-by-customer.tool.js");
    mockGetInvoices.mockResolvedValue({
      body: {
        invoices: [
          bill("c-big", "Big Client", [["200", 9000]]),
          bill("c-small", "Small Client", [["200", 1000]]),
        ],
      },
    });
    mockGetBankTransactions.mockResolvedValue({
      body: { bankTransactions: [bill("c-small", "Small Client", [["200", 500]])] },
    });
    mockGetCreditNotes.mockResolvedValue({
      body: { creditNotes: [bill("c-big", "Big Client", [["200", 2000]])] },
    });

    const result = await tool().handler({ dateFrom: "2026-01-01", dateTo: "2026-12-31" }, {} as never);
    const text = textOf(result);

    expect(mockGetInvoices.mock.calls[0]![2]).toMatch(/^Type=="ACCREC"&&/);
    expect(mockGetBankTransactions.mock.calls[0]![2]).toMatch(/^Type=="RECEIVE"&&/);
    expect(mockGetCreditNotes.mock.calls[0]![2]).toMatch(/^Type=="ACCRECCREDIT"&&/);
    expect(text).toContain("Sales by customer, 2026-01-01 to 2026-12-31");
    const ranked = text.match(/\d+\. [^\n]+/g) ?? [];
    expect(ranked[0]).toMatch(/^1\. Big Client: 7,000\.00/);
    expect(ranked[1]).toMatch(/^2\. Small Client: 1,500\.00/);
    expect(text).toContain("Total: 8,500.00 across 2 customers");
  });
});
