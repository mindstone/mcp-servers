import { z } from 'zod';
import {
  handleReadSpreadsheet,
  handleReadSpreadsheetValues,
  handleCreateSpreadsheet,
  handleAppendValues,
  handleUpdateValues,
  handleClearValues,
  handleListSheets,
  handleAddSheet,
  handleDeleteSheet,
  handleDuplicateSheet,
  handleUpdateSheet,
  handleInsertDimension,
  handleExtractSpreadsheetId,
  handleBatchGetValues,
  handleBatchUpdateValues,
  handleFindReplace,
  handleFormatCells
} from '../sheets-handlers.js';
import { aliased, argumentFields, emailShape, string, number, boolean, strings, arraySchema } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const editSheetShape = {
  ...emailShape,
  spreadsheet_id: string,
  title: string.optional(),
  new_title: string.optional(),
  position: number.optional(),
};
export const editSheetSchema = aliased(z.union([
  z.object({ ...editSheetShape, sheet_id: number, sheet_title: string.optional() }),
  z.object({ ...editSheetShape, sheet_id: number.optional(), sheet_title: string }),
]), { spreadsheet_id: 'spreadsheetId', sheet_id: 'sheetId', sheet_title: 'sheetTitle' });

const dimensionShape = {
  ...emailShape,
  spreadsheet_id: string,
  dimension: z.enum(['ROWS', 'COLUMNS']),
  start_index: number,
  count: number.optional(),
  inherit_from: z.enum(['before', 'after']).optional(),
};
const colorSchema = z.union([z.object({
  red: number.optional(), green: number.optional(), blue: number.optional(), alpha: number.optional(),
}), arraySchema]);

// Any whole number from 1 up, as before Zod 4, whose int() also stops at the largest safe integer.
const wholeLimit = z.number().min(1).refine(Number.isInteger).optional();
const limitAliases = { max_rows: 'maxRows', max_cols: 'maxCols' } as const;

export function readSpreadsheetValuesMessage(args: unknown): string {
  const fields = argumentFields(args);
  // Each limit is read with the schema's own alias fallback, in the order the schema lists them.
  const invalidLimits = !fields ? [] : Object.entries(limitAliases)
    .filter(([canonical, legacy]) => !wholeLimit.validate(fields[canonical] ?? fields[legacy]))
    .map(([canonical]) => canonical);
  if (invalidLimits.length) {
    return `Invalid read spreadsheet values parameters: ${invalidLimits.join(', ')} must be positive whole numbers.`;
  }
  return 'Invalid read spreadsheet values parameters. Required: spreadsheet_id, range; email is optional.';
}

const readSpreadsheetSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  range: string.optional(),
  max_rows: number.optional(),
  max_cols: number.optional(),
  return_json: boolean.optional(),
  value_view: z.enum(['formatted', 'shaped', 'formula', 'unformatted']).optional(),
  anchor_mode: z.enum(['auto', 'always', 'never']).optional(),
  continuation_token: string.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  max_rows: 'maxRows',
  max_cols: 'maxCols',
  return_json: 'returnJson',
  value_view: 'valueView',
  anchor_mode: 'anchorMode',
  continuation_token: 'continuationToken',
});

export const readSpreadsheetValuesSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  range: string,
  max_rows: wholeLimit,
  max_cols: wholeLimit,
  major_dimension: z.enum(['ROWS', 'COLUMNS']).optional(),
  return_json: boolean.optional(),
  value_view: z.enum(['formatted', 'shaped', 'formula', 'unformatted']).optional(),
  anchor_mode: z.enum(['auto', 'always', 'never']).optional(),
  continuation_token: string.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  max_rows: 'maxRows',
  max_cols: 'maxCols',
  major_dimension: 'majorDimension',
  return_json: 'returnJson',
  value_view: 'valueView',
  anchor_mode: 'anchorMode',
  continuation_token: 'continuationToken',
});

const createSpreadsheetSchema = aliased(z.object({
  ...emailShape,
  title: string,
  sheet_titles: strings.optional(),
}), { sheet_titles: 'sheetTitles' });

// One check of the whole list, as 0.5.14 did: checking row by row costs memory for every row
// of a large write (GHSA-mrhx-c7xc-m3w5 is about the same per-item cost).
const isSheetRows = (value: unknown): value is unknown[][] => Array.isArray(value) && value.every(Array.isArray);
const sheetRows = z.custom<unknown[][]>(isSheetRows);
// The same for a batch: one pass over every entry, rather than a Zod object per entry.
const sheetRanges = z.custom<Array<{ range: string; values: unknown[][] }>>(value => Array.isArray(value)
  && value.every(entry => typeof entry === 'object' && entry !== null
    && typeof (entry as { range?: unknown }).range === 'string'
    && isSheetRows((entry as { values?: unknown }).values)));

const writeValuesSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  range: string,
  values: sheetRows,
  value_input_option: z.enum(['RAW', 'USER_ENTERED']).optional(),
  overwrite_formulas: boolean.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  value_input_option: 'valueInputOption',
  overwrite_formulas: 'overwriteFormulas',
});

const clearSpreadsheetValuesSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  range: string,
}), { spreadsheet_id: 'spreadsheetId' });

const listSpreadsheetSheetsSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
}), { spreadsheet_id: 'spreadsheetId' });

const addSpreadsheetSheetSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  title: string,
  row_count: number.optional(),
  column_count: number.optional(),
}), { spreadsheet_id: 'spreadsheetId', row_count: 'rowCount', column_count: 'columnCount' });

const deleteSpreadsheetSheetSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  sheet_id: number,
}), { spreadsheet_id: 'spreadsheetId', sheet_id: 'sheetId' });

const insertSpreadsheetDimensionSchema = aliased(z.union([
  z.object({ ...dimensionShape, sheet_id: number, sheet_title: string.optional() }),
  z.object({ ...dimensionShape, sheet_id: number.optional(), sheet_title: string }),
]), { spreadsheet_id: 'spreadsheetId', sheet_id: 'sheetId', sheet_title: 'sheetTitle', start_index: 'startIndex', inherit_from: 'inheritFrom' });

const extractSpreadsheetIdSchema = z.object({
  input: string,
});

const batchGetSpreadsheetValuesSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  ranges: strings,
  major_dimension: z.enum(['ROWS', 'COLUMNS']).optional(),
  return_json: boolean.optional(),
  value_view: z.enum(['formatted', 'shaped', 'formula', 'unformatted']).optional(),
  anchor_mode: z.enum(['auto', 'always', 'never']).optional(),
  continuation_token: string.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  major_dimension: 'majorDimension',
  return_json: 'returnJson',
  value_view: 'valueView',
  anchor_mode: 'anchorMode',
  continuation_token: 'continuationToken',
});

const batchUpdateSpreadsheetValuesSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  data: sheetRanges,
  value_input_option: z.enum(['RAW', 'USER_ENTERED']).optional(),
  overwrite_formulas: boolean.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  value_input_option: 'valueInputOption',
  overwrite_formulas: 'overwriteFormulas',
});

const findReplaceSpreadsheetSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  find: string,
  replacement: string,
  sheet_id: number.optional(),
  match_case: boolean.optional(),
  match_entire_cell: boolean.optional(),
  search_by_regex: boolean.optional(),
  include_formulas: boolean.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  sheet_id: 'sheetId',
  match_case: 'matchCase',
  match_entire_cell: 'matchEntireCell',
  search_by_regex: 'searchByRegex',
  include_formulas: 'includeFormulas',
});

const formatSpreadsheetCellsSchema = aliased(z.object({
  ...emailShape,
  spreadsheet_id: string,
  sheet_id: number,
  start_row_index: number,
  end_row_index: number,
  start_column_index: number,
  end_column_index: number,
  bold: boolean.optional(),
  italic: boolean.optional(),
  underline: boolean.optional(),
  strikethrough: boolean.optional(),
  font_size: number.optional(),
  text_color: colorSchema.optional(),
  background_color: colorSchema.optional(),
  border_style: string.optional(),
  border_color: colorSchema.optional(),
}), {
  spreadsheet_id: 'spreadsheetId',
  sheet_id: 'sheetId',
  start_row_index: 'startRowIndex',
  end_row_index: 'endRowIndex',
  start_column_index: 'startColumnIndex',
  end_column_index: 'endColumnIndex',
  font_size: 'fontSize',
  text_color: 'textColor',
  background_color: 'backgroundColor',
  border_style: 'borderStyle',
  border_color: 'borderColor',
});

export function registerSheets(register: RegisterTool): void {
  register('read_workspace_spreadsheet', readSpreadsheetSchema,
    'Invalid read spreadsheet parameters. Required: email, spreadsheet_id',
    handleReadSpreadsheet);
  register('read_workspace_spreadsheet_values', readSpreadsheetValuesSchema,
    readSpreadsheetValuesMessage,
    handleReadSpreadsheetValues);
  register('create_workspace_spreadsheet', createSpreadsheetSchema,
    'Invalid create spreadsheet parameters. Required: email, title',
    handleCreateSpreadsheet);
  register('append_to_workspace_spreadsheet', writeValuesSchema,
    'Invalid append spreadsheet parameters. Required: email, spreadsheet_id, range, values',
    handleAppendValues);
  register('update_workspace_spreadsheet_values', writeValuesSchema,
    'Invalid update spreadsheet values parameters. Required: email, spreadsheet_id, range, values',
    handleUpdateValues);
  register('clear_workspace_spreadsheet_values', clearSpreadsheetValuesSchema,
    'Invalid clear spreadsheet values parameters. Required: email, spreadsheet_id, range',
    handleClearValues);
  register('list_workspace_spreadsheet_sheets', listSpreadsheetSheetsSchema,
    'Invalid list spreadsheet sheets parameters. Required: email, spreadsheet_id',
    handleListSheets);
  register('add_workspace_spreadsheet_sheet', addSpreadsheetSheetSchema,
    'Invalid add spreadsheet sheet parameters. Required: email, spreadsheet_id, title',
    handleAddSheet);
  register('delete_workspace_spreadsheet_sheet', deleteSpreadsheetSheetSchema,
    'Invalid delete spreadsheet sheet parameters. Required: email, spreadsheet_id, sheet_id',
    handleDeleteSheet);
  register('duplicate_workspace_spreadsheet_sheet', editSheetSchema,
    'Invalid duplicate spreadsheet sheet parameters. Required: spreadsheet_id, sheet_id (number) or sheet_title (string). Optional: title (string), position (number)',
    handleDuplicateSheet);
  register('update_workspace_spreadsheet_sheet', editSheetSchema,
    'Invalid update spreadsheet sheet parameters. Required: spreadsheet_id, sheet_id (number) or sheet_title (string). Optional: title (string), position (number)',
    handleUpdateSheet);
  register('insert_workspace_spreadsheet_dimension', insertSpreadsheetDimensionSchema,
    'Invalid insert dimension parameters. Required: spreadsheet_id, sheet_id (number) or sheet_title (string), dimension ("ROWS" or "COLUMNS"), start_index (number). Optional: count (number), inherit_from ("before" or "after")',
    handleInsertDimension);
  register('extract_workspace_spreadsheet_id', extractSpreadsheetIdSchema,
    'Invalid extract spreadsheet ID parameters. Required: input',
    handleExtractSpreadsheetId);
  register('batch_read_workspace_spreadsheet_values', batchGetSpreadsheetValuesSchema,
    'Invalid batch get spreadsheet values parameters. Required: email, spreadsheet_id, ranges (array of strings)',
    handleBatchGetValues);
  register('batch_update_workspace_spreadsheet_values', batchUpdateSpreadsheetValuesSchema,
    'Invalid batch update spreadsheet values parameters. Required: email, spreadsheet_id, data (array of {range, values})',
    handleBatchUpdateValues);
  register('find_and_replace_workspace_spreadsheet', findReplaceSpreadsheetSchema,
    'Invalid find and replace parameters. Required: email, spreadsheet_id, find, replacement',
    handleFindReplace);
  register('format_workspace_spreadsheet_cells', formatSpreadsheetCellsSchema,
    'Invalid format cells parameters. Required: email, spreadsheet_id, sheet_id, start_row_index, end_row_index, start_column_index, end_column_index',
    handleFormatCells);
}
