import { beforeEach, describe, expect, it, vi } from "vitest";

// Reports reach the AI as readable tables that name the period they cover.
// All data here is made up.

const mockAuthenticate = vi.fn();
const mockGetReportProfitAndLoss = vi.fn();
const mockGetAccounts = vi.fn();
const mockGetOrganisations = vi.fn();

async function importTool(path: string) {
  vi.resetModules();
  vi.doMock("../src/clients/xero-client.js", () => ({
    xeroClient: {
      tenantId: "tenant-1",
      authenticate: mockAuthenticate,
      accountingApi: {
        getReportProfitAndLoss: mockGetReportProfitAndLoss,
        getAccounts: mockGetAccounts,
        getOrganisations: mockGetOrganisations,
      },
    },
  }));
  return (await import(path)).default;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

const cell = (value: string) => ({ value, attributes: [{ id: "account", value: "acc-guid-1" }] });

describe("report output", () => {
  beforeEach(() => {
    for (const mock of [mockAuthenticate, mockGetReportProfitAndLoss, mockGetAccounts, mockGetOrganisations]) {
      mock.mockReset();
    }
  });

  it("list-profit-and-loss names the period from the report titles, not the day it ran, as a table", async () => {
    const tool = await importTool("../src/tools/list/list-profit-and-loss.tool.js");
    mockGetReportProfitAndLoss.mockResolvedValue({
      body: {
        reports: [
          {
            reportName: "Profit and Loss",
            reportDate: "3 December 2026",
            reportTitles: ["Profit and Loss", "Example Co", "1 November 2026 to 30 November 2026"],
            rows: [
              { rowType: "Header", cells: [{ value: "" }, { value: "Nov 2026" }, { value: "Oct 2026" }] },
              {
                rowType: "Section",
                title: "Operating Expenses",
                rows: [
                  { rowType: "Row", cells: [cell("Travel"), cell("1200.00"), cell("800.00")] },
                  { rowType: "SummaryRow", cells: [{ value: "Total Operating Expenses" }, { value: "1200.00" }, { value: "800.00" }] },
                ],
              },
            ],
          },
        ],
      },
    });

    const result = await tool().handler(
      { fromDate: "2026-11-01", toDate: "2026-11-30", periods: 1, timeframe: "MONTH" },
      {} as never,
    );
    const text = textOf(result);

    expect(text).toContain("1 November 2026 to 30 November 2026");
    expect(text).not.toContain("3 December 2026");
    expect(text).toContain("Columns:  | Nov 2026 | Oct 2026");
    expect(text).toContain("Operating Expenses\nTravel | 1200.00 | 800.00\nTotal Operating Expenses | 1200.00 | 800.00");
    expect(text).not.toContain("acc-guid-1");
  });

  it("list-profit-and-loss passes a tracking category and option to Xero", async () => {
    const tool = await importTool("../src/tools/list/list-profit-and-loss.tool.js");
    mockGetReportProfitAndLoss.mockResolvedValue({ body: { reports: [{ reportName: "Profit and Loss", rows: [] }] } });

    await tool().handler({ trackingCategoryID: "tc-1", trackingOptionID: "to-1" }, {} as never);

    const args = mockGetReportProfitAndLoss.mock.calls[0]!;
    // Xero's order: category 1, category 2, option 1, option 2.
    expect(args.slice(5, 9)).toEqual(["tc-1", undefined, "to-1", undefined]);
  });

  it("list-accounts filters by class and shows each account's class and bank type", async () => {
    const tool = await importTool("../src/tools/list/list-accounts.tool.js");
    mockGetAccounts.mockResolvedValue({
      body: {
        accounts: [
          { name: "Company card", code: "092", _class: "ASSET", type: "BANK", bankAccountType: "CREDITCARD", status: "ACTIVE" },
        ],
      },
    });

    const result = await tool().handler({ accountClass: "ASSET" }, {} as never);
    const text = textOf(result);

    expect(mockGetAccounts.mock.calls[0]![2]).toBe('Class=="ASSET"');
    expect(text).toContain("Class: ASSET");
    expect(text).toContain("Bank Account Type: CREDITCARD");
  });

  it("list-organisation-details shows a value or its fallback, never the code between them", async () => {
    const tool = await importTool("../src/tools/list/list-organisation-details.tool.js");
    mockGetOrganisations.mockResolvedValue({
      body: { organisations: [{ name: "Example Co", baseCurrency: "GBP" }] },
    });

    const text = textOf(await tool().handler({}, {} as never));

    expect(text).toContain("Name: Example Co");
    expect(text).toContain("Legal Name: No legal name available.");
    expect(text).not.toContain("||");
    expect(text).not.toContain("undefined");
  });
});
