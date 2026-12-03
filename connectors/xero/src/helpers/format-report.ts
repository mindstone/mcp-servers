import { ReportWithRow } from "xero-node";

interface ReportLine {
  rowType?: unknown;
  title?: string;
  cells?: Array<{ value?: string }>;
  rows?: ReportLine[];
}

const cellsOf = (row: ReportLine): string =>
  (row.cells ?? []).map((cell) => cell.value ?? "").join(" | ");

/**
 * A Xero report as a plain table: its titles (which name the period it
 * covers), its column headings, then each section's rows and totals, one row
 * per line with cells separated by " | ". Xero's own JSON repeats every
 * account id on every cell, which makes a year's report several times longer
 * to read without telling the AI anything more.
 */
export function formatReport(report: ReportWithRow): string {
  const lines: string[] = [];
  const titles = report.reportTitles?.filter(Boolean) ?? [];
  lines.push(...(titles.length > 0 ? titles : [report.reportName ?? "Report"]));
  if (report.updatedDateUTC) lines.push(`Updated: ${report.updatedDateUTC.toISOString()}`);

  for (const row of (report.rows ?? []) as ReportLine[]) {
    if (String(row.rowType) === "Header") {
      lines.push("", `Columns: ${cellsOf(row)}`);
      continue;
    }
    if (row.title) lines.push("", row.title);
    if (row.cells?.length) lines.push(cellsOf(row));
    for (const inner of row.rows ?? []) lines.push(cellsOf(inner));
  }
  return lines.join("\n");
}
