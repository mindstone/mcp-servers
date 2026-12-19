/**
 * Utilities for formatting Google Sheets content and parsing URLs.
 */

import type {
  AnchorReadResponse,
  CellTriad,
  DimensionInsertResponse,
  SheetDuplicateResponse,
  SheetInfo,
  SheetUpdateResponse,
  ShapedReadResponse,
  SpreadsheetResponse,
  SuspiciousWriteWarning,
} from './types.js';
import { wrapUntrustedContent } from '../../utils/untrusted-controls.js';
import { firstRowOfA1 } from './a1Utils.js';

export const VALUES_TRUNCATION_NOTICE = 'Data truncated by max_rows/max_cols; re-read an explicit range to retrieve omitted cells.';

/**
 * Construct a Google Sheets URL from spreadsheet ID
 */
export function constructSpreadsheetUrl(spreadsheetId: string): string {
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
}

/**
 * Extract spreadsheet ID from various Google Sheets URL formats.
 * Supports:
 * - https://docs.google.com/spreadsheets/d/{id}/edit
 * - https://docs.google.com/spreadsheets/d/{id}/edit#gid=0
 * - https://docs.google.com/spreadsheets/d/{id}
 * - sheets.google.com/spreadsheets/d/{id}/...
 * - Just the spreadsheet ID itself
 */
export function extractSpreadsheetIdFromUrl(input: string): string | null {
  if (!input || typeof input !== 'string') {
    return null;
  }

  const trimmed = input.trim();

  // If it looks like just an ID (alphanumeric with hyphens/underscores, ~44 chars)
  if (/^[a-zA-Z0-9_-]{20,60}$/.test(trimmed)) {
    return trimmed;
  }

  // Try to extract from URL patterns
  const patterns = [
    // Standard Google Sheets URL
    /docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/,
    // Alternative domain
    /sheets\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/,
    // URL-encoded
    /docs\.google\.com%2Fspreadsheets%2Fd%2F([a-zA-Z0-9_-]+)/,
  ];

  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match && match[1]) {
      return match[1];
    }
  }

  return null;
}

/**
 * Format spreadsheet metadata as human-readable header
 */
export function formatSpreadsheetHeader(
  title: string,
  spreadsheetId: string,
  options?: {
    truncated?: boolean;
    sheetCount?: number;
    range?: string;
  }
): string {
  const lines: string[] = [
    `Spreadsheet: ${title}`,
    `URL: ${constructSpreadsheetUrl(spreadsheetId)}`,
    `ID: ${spreadsheetId}`,
  ];

  if (options?.range) {
    lines.push(`Range: ${options.range}`);
  }

  if (options?.sheetCount !== undefined) {
    lines.push(`Sheets: ${options.sheetCount}`);
  }

  if (options?.truncated) {
    lines.push('Status: TRUNCATED (data exceeded row/column limit)');
  }

  lines.push('---');
  return wrapUntrustedContent(lines.join('\n'), 'google-workspace:sheets:values');
}

/**
 * Format 2D array of values as a text table
 */
export function formatValuesAsTable(
  values: (string | number | boolean | null)[][] | undefined,
  options?: {
    maxColWidth?: number;
    includeRowNumbers?: boolean;
    /** Number shown for the first row: the sheet row the values start at (default 1). */
    firstRowNumber?: number;
  }
): string {
  if (!values || values.length === 0) {
    return '(empty)';
  }

  const maxColWidth = options?.maxColWidth ?? 30;
  const includeRowNumbers = options?.includeRowNumbers ?? true;
  const firstRowNumber = options?.firstRowNumber ?? 1;

  // Find the maximum width for each column
  const colWidths: number[] = [];
  const numCols = Math.max(...values.map(row => row.length));

  for (let col = 0; col < numCols; col++) {
    let maxWidth = 0;
    for (const row of values) {
      const cellValue = row[col];
      const cellStr = cellValue !== null && cellValue !== undefined ? String(cellValue) : '';
      maxWidth = Math.max(maxWidth, Math.min(cellStr.length, maxColWidth));
    }
    colWidths.push(maxWidth || 1);
  }

  // Calculate row number width
  const rowNumWidth = includeRowNumbers ? String(firstRowNumber + values.length - 1).length + 1 : 0;

  // Build the table
  const lines: string[] = [];

  for (let rowIdx = 0; rowIdx < values.length; rowIdx++) {
    const row = values[rowIdx];
    const cells: string[] = [];

    if (includeRowNumbers) {
      cells.push(String(firstRowNumber + rowIdx).padStart(rowNumWidth - 1) + '|');
    }

    for (let col = 0; col < numCols; col++) {
      const cellValue = row[col];
      let cellStr = cellValue !== null && cellValue !== undefined ? String(cellValue) : '';

      // Truncate if too long
      if (cellStr.length > maxColWidth) {
        cellStr = cellStr.substring(0, maxColWidth - 3) + '...';
      }

      // Pad to column width
      cells.push(cellStr.padEnd(colWidths[col]));
    }

    lines.push(cells.join(' | '));
  }

  return wrapUntrustedContent(lines.join('\n'), 'google-workspace:sheets:shaped-read');
}

function formatShapedCell(cell: CellTriad): string | number | boolean | null {
  if (cell.formula) {
    if (cell.value !== null && cell.value !== undefined && String(cell.value).trim().length > 0) {
      return `${cell.formula} → ${cell.value}`;
    }
    return cell.formula;
  }
  return cell.value;
}

function formatAnchorRows(rows: CellTriad[][], startRow: number): string {
  const tableRows = rows.map((row, index) => [
    startRow + index,
    ...row.map((cell) => formatShapedCell(cell)),
  ]);

  return formatValuesAsTable(tableRows, { includeRowNumbers: false });
}

/**
 * Sheet row number to show for the first row of values read from `range`.
 * Values grouped by COLUMNS, or a range that can't be parsed, are numbered from 1.
 */
export function firstSheetRowNumber(range: string | undefined, majorDimension?: 'ROWS' | 'COLUMNS'): number {
  if (majorDimension === 'COLUMNS') {
    return 1;
  }
  return firstRowOfA1(range) ?? 1;
}

export function formatShapedReadResponse(
  response: ShapedReadResponse,
  options?: { majorDimension?: 'ROWS' | 'COLUMNS' },
): string {
  const lines: string[] = [
    `Range: ${response.range}`,
    `Rows: ${response.rowCount}, Columns: ${response.columnCount}`,
    `Formula cells: ${response.formulaCellCount}`,
  ];

  if (response.truncated) {
    lines.push(VALUES_TRUNCATION_NOTICE);
  }

  if (response.inferredHeaders && response.inferredHeaders.length > 0 && response.inferredHeaderConfidence) {
    lines.push(
      `Inferred headers (${response.inferredHeaderConfidence} confidence): ${response.inferredHeaders.join(' | ')}`,
    );
  }

  if (response.columnTypes && response.columnTypes.length > 0) {
    lines.push(`Column types: ${response.columnTypes.join(' | ')}`);
  }

  lines.push('---');

  const tableRows = response.cells.map((row) => row.map((cell) => formatShapedCell(cell)));
  lines.push(formatValuesAsTable(tableRows, {
    firstRowNumber: firstSheetRowNumber(response.range, options?.majorDimension),
  }));

  if (response.warnings && response.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of response.warnings) {
      lines.push(`  - ${warning.kind}: ${warning.message}`);
    }
  }

  return wrapUntrustedContent(lines.join('\n'), 'google-workspace:sheets:anchor-read');
}

export function formatAnchorReadResponse(response: AnchorReadResponse): string {
  const lines: string[] = [
    `Range: ${response.range}`,
    `Total rows: ${response.rowCount}  |  Columns: ${response.columnCount}`,
    '[ANCHOR ENVELOPE — partial data only]',
    '',
    `First ${response.firstRows.length} rows:`,
    formatAnchorRows(response.firstRows, response.firstRowsStartRow),
  ];

  if (response.lastRows && response.lastRows.length > 0 && response.lastRowsStartRow !== undefined) {
    lines.push('');
    lines.push(`Last ${response.lastRows.length} rows:`);
    lines.push(formatAnchorRows(response.lastRows, response.lastRowsStartRow));
  }

  if (response.columnSummary.length > 0) {
    lines.push('');
    lines.push('Column summary:');
    for (const column of response.columnSummary) {
      const headerLabel = column.headerSample ? ` (${column.headerSample})` : '';
      lines.push(
        `  ${column.column}${headerLabel}: ${column.nonEmptyCount}/${response.rowCount} non-empty, type: ${column.inferredType}`,
      );
    }
  }

  if (response.nextEmptyRow !== undefined) {
    lines.push('');
    lines.push(`Next empty row: ${response.nextEmptyRow}`);
  }

  if (response.omittedRowsSummary) {
    lines.push(response.omittedRowsSummary);
  }

  if (response.continuationToken) {
    const displayToken = response.continuationToken.length > 32
      ? `${response.continuationToken.slice(0, 32)}...`
      : response.continuationToken;
    lines.push('Use continuation_token to read omitted rows if needed.');
    lines.push('');
    lines.push(`continuationToken: ${displayToken} (truncated for display; copy from JSON form if needed)`);
  }

  if (response.warnings && response.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of response.warnings) {
      lines.push(`  - ${warning.kind}: ${warning.message}`);
    }
  }

  return wrapUntrustedContent(lines.join('\n'), 'google-workspace:sheets:sheets-list');
}

/**
 * Format sheet info list as text
 */
export function formatSheetsListAsText(sheets: SheetInfo[]): string {
  if (!sheets || sheets.length === 0) {
    return 'No sheets found.';
  }

  const lines: string[] = [];
  lines.push(`Sheets: ${sheets.length}\n`);

  for (const sheet of sheets) {
    let line = `${sheet.index + 1}. ${sheet.title}`;
    if (sheet.rowCount !== undefined && sheet.columnCount !== undefined) {
      line += ` (${sheet.rowCount} rows x ${sheet.columnCount} cols)`;
    }
    line += ` [sheetId: ${sheet.sheetId}]`;
    lines.push(line);
  }

  return lines.join('\n');
}

/**
 * Format a complete spreadsheet response as human-readable text
 */
export function formatSpreadsheetAsText(response: SpreadsheetResponse): string {
  const header = formatSpreadsheetHeader(response.title, response.spreadsheetId, {
    truncated: response.truncated,
    sheetCount: response.sheets?.length,
  });

  const parts: string[] = [header];

  // Add sheets list if present
  if (response.sheets && response.sheets.length > 0) {
    parts.push(formatSheetsListAsText(response.sheets));
  }

  // Add values table if present
  if (response.values && response.values.length > 0) {
    if (response.sheets) {
      parts.push(''); // Add blank line separator
      parts.push('Data:');
    }
    parts.push(formatValuesAsTable(response.values, { firstRowNumber: firstSheetRowNumber(response.valuesRange) }));
  }

  return wrapUntrustedContent(parts.join('\n'), `google-workspace:sheets:spreadsheet/${response.spreadsheetId}`);
}

/**
 * Format an operation result message
 */
export function formatOperationResult(
  operation: string,
  spreadsheetId: string,
  details?: {
    updatedCells?: number;
    updatedRows?: number;
    clearedRange?: string;
    sheetTitle?: string;
    warnings?: SuspiciousWriteWarning[];
  }
): string {
  const lines: string[] = [
    `${operation} completed successfully!`,
    '',
    `URL: ${constructSpreadsheetUrl(spreadsheetId)}`,
  ];

  if (details?.updatedCells !== undefined) {
    lines.push(`Updated cells: ${details.updatedCells}`);
  }
  if (details?.updatedRows !== undefined) {
    lines.push(`Updated rows: ${details.updatedRows}`);
  }
  if (details?.clearedRange) {
    lines.push(`Cleared range: ${wrapUntrustedContent(details.clearedRange, spreadsheetSource(spreadsheetId))}`);
  }
  if (details?.sheetTitle) {
    lines.push(`Sheet: ${details.sheetTitle}`);
  }
  return lines.join('\n') + formatWriteWarnings(spreadsheetId, details?.warnings);
}

export function formatWriteWarnings(spreadsheetId: string, warnings: SuspiciousWriteWarning[] | undefined): string {
  if (!warnings?.length) return '';
  const details = warnings.map(warning => `- ${warning.detail}`).join('\n');
  return `\n\nWarnings:\n${wrapUntrustedContent(details, spreadsheetSource(spreadsheetId))}`;
}

function spreadsheetSource(spreadsheetId: string): string {
  return `google-workspace:sheets:spreadsheet/${spreadsheetId}`;
}

/**
 * Result of list_workspace_spreadsheet_sheets: header + one line per sheet,
 * enveloped (spreadsheet and sheet titles are authored in Google).
 */
export function formatSheetListResultAsText(response: SpreadsheetResponse): string {
  const header = `Spreadsheet: ${response.title}\nURL: ${response.spreadsheetUrl}\n---\n`;
  return wrapUntrustedContent(header + formatSheetsListAsText(response.sheets || []), spreadsheetSource(response.spreadsheetId));
}

/**
 * Result of add_workspace_spreadsheet_sheet (title enveloped).
 */
export function formatSheetAddedAsText(spreadsheetId: string, sheet: SheetInfo): string {
  const text = formatOperationResult('Add sheet', spreadsheetId, { sheetTitle: sheet.title }) + `\nSheet ID: ${sheet.sheetId}`;
  return wrapUntrustedContent(text, spreadsheetSource(spreadsheetId));
}

function sheetPositionMismatch(actual: number, requested: number): string | undefined {
  return actual !== requested
    ? `WARNING: the requested position was ${requested}, but the spreadsheet reports position ${actual}. Check list_workspace_spreadsheet_sheets before going on.`
    : undefined;
}

/**
 * Result of duplicate_workspace_spreadsheet_sheet (title enveloped).
 */
export function formatSheetDuplicatedAsText(data: SheetDuplicateResponse): string {
  const lines = [
    `Duplicated sheet ${data.sourceSheetId} as "${data.sheet.title}" [sheetId: ${data.sheet.sheetId}] at position ${data.sheet.index} (0 = first).`,
  ];
  const mismatch = sheetPositionMismatch(data.sheet.index, data.requestedPosition);
  if (mismatch) lines.push(mismatch);
  return wrapUntrustedContent(lines.join('\n'), spreadsheetSource(data.spreadsheetId));
}

/**
 * Result of update_workspace_spreadsheet_sheet (title enveloped).
 */
export function formatSheetUpdatedAsText(data: SheetUpdateResponse): string {
  if (!data.changed) {
    return wrapUntrustedContent(
      `No change: sheet "${data.sheet.title}" [sheetId: ${data.sheet.sheetId}] already has that title and position (${data.sheet.index}, 0 = first).`,
      spreadsheetSource(data.spreadsheetId)
    );
  }
  const lines = [
    `Sheet updated: "${data.sheet.title}" [sheetId: ${data.sheet.sheetId}] at position ${data.sheet.index} (0 = first).`,
  ];
  const mismatch = sheetPositionMismatch(data.sheet.index, data.requestedPosition);
  if (mismatch) lines.push(mismatch);
  return wrapUntrustedContent(lines.join('\n'), spreadsheetSource(data.spreadsheetId));
}

/**
 * Result of insert_workspace_spreadsheet_dimension: the inserted range in A1
 * notation and what moved (sheet title enveloped).
 */
export function formatDimensionInsertedAsText(data: DimensionInsertResponse): string {
  const isRows = data.dimension === 'ROWS';
  const unit = isRows ? 'row' : 'column';
  const units = `${data.count} ${unit}${data.count !== 1 ? 's' : ''}`;
  const side = data.inheritFromBefore ? 'before' : 'after';
  const lines = [
    `Inserted ${units} in "${data.sheet.title}" [sheetId: ${data.sheet.sheetId}]: ${data.a1Range}, formatted like the ${unit} ${side} them.`,
    `Cells that were at ${unit} index ${data.startIndex} (0-based) and beyond moved ${isRows ? 'down' : 'right'} by ${data.count}; formulas that refer to them were adjusted by Google. Re-read before writing to cell addresses noted earlier.`,
  ];
  return wrapUntrustedContent(lines.join('\n'), spreadsheetSource(data.spreadsheetId));
}
