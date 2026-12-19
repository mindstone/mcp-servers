export interface ParsedA1 {
  sheetName?: string;
  startCol?: string;
  startRow?: number;
  endCol?: string;
  endRow?: number;
  isUnbounded: boolean;
  isFullSheet: boolean;
  raw: string;
}

interface ParsedA1Token {
  col?: string;
  row?: number;
}

interface ParsedA1Bounds {
  startCol?: string;
  startRow?: number;
  endCol?: string;
  endRow?: number;
  isUnbounded: boolean;
}

const SIMPLE_SHEET_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const A1_CELL_TOKEN_REGEX = /^\$?([A-Za-z]{1,3})\$?([1-9]\d*)$/;
const A1_COLUMN_TOKEN_REGEX = /^\$?([A-Za-z]{1,3})$/;
const A1_ROW_TOKEN_REGEX = /^([1-9]\d*)$/;
const R1C1_REFERENCE_REGEX = /^R[1-9]\d*C[1-9]\d*(?::R[1-9]\d*C[1-9]\d*)?$/i;

export class ActionableA1Error extends Error {
  readonly suggestion: string;

  constructor(message: string, suggestion: string) {
    super(message);
    this.name = 'ActionableA1Error';
    this.suggestion = suggestion;
  }
}

function tryUnquoteSheetName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed.startsWith('\'') || !trimmed.endsWith('\'')) {
    return null;
  }

  const inner = trimmed.slice(1, -1);
  let output = '';

  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i];
    if (char === '\'') {
      if (inner[i + 1] !== '\'') {
        return null;
      }
      output += '\'';
      i += 1;
      continue;
    }
    output += char;
  }

  return output;
}

function parseSheetNameToken(sheetPart: string): string | null {
  const trimmed = sheetPart.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('\'')) {
    return tryUnquoteSheetName(trimmed);
  }

  return trimmed;
}

function splitSheetAndRange(input: string): { sheetPart: string; rangePart: string } | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('\'')) {
    let cursor = 1;
    while (cursor < trimmed.length) {
      if (trimmed[cursor] === '\'') {
        if (trimmed[cursor + 1] === '\'') {
          cursor += 2;
          continue;
        }
        cursor += 1;
        if (trimmed[cursor] === '!') {
          return {
            sheetPart: trimmed.slice(0, cursor),
            rangePart: trimmed.slice(cursor + 1),
          };
        }
        break;
      }
      cursor += 1;
    }
  }

  const bangIndex = trimmed.indexOf('!');
  if (bangIndex === -1) {
    return null;
  }

  return {
    sheetPart: trimmed.slice(0, bangIndex),
    rangePart: trimmed.slice(bangIndex + 1),
  };
}

function parseA1Token(token: string): ParsedA1Token | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }

  const cellMatch = trimmed.match(A1_CELL_TOKEN_REGEX);
  if (cellMatch) {
    return {
      col: cellMatch[1].toUpperCase(),
      row: Number.parseInt(cellMatch[2], 10),
    };
  }

  const columnMatch = trimmed.match(A1_COLUMN_TOKEN_REGEX);
  if (columnMatch) {
    return {
      col: columnMatch[1].toUpperCase(),
    };
  }

  const rowMatch = trimmed.match(A1_ROW_TOKEN_REGEX);
  if (rowMatch) {
    return {
      row: Number.parseInt(rowMatch[1], 10),
    };
  }

  return null;
}

function parseRangeBounds(rangePart: string): ParsedA1Bounds | null {
  const trimmed = rangePart.trim();
  if (!trimmed) {
    return null;
  }

  const segments = trimmed.split(':');
  if (segments.length > 2) {
    return null;
  }

  const start = parseA1Token(segments[0]);
  if (!start) {
    return null;
  }

  if (segments.length === 1) {
    const isUnbounded = start.col === undefined || start.row === undefined;
    return {
      startCol: start.col,
      startRow: start.row,
      endCol: start.col,
      endRow: start.row,
      isUnbounded,
    };
  }

  const end = parseA1Token(segments[1]);
  if (!end) {
    return null;
  }

  return {
    startCol: start.col,
    startRow: start.row,
    endCol: end.col,
    endRow: end.row,
    isUnbounded:
      start.col === undefined ||
      end.col === undefined ||
      start.row === undefined ||
      end.row === undefined,
  };
}

function isBareA1LikeReference(input: string): boolean {
  return parseRangeBounds(input) !== null;
}

function looksLikeR1C1Reference(input: string): boolean {
  return R1C1_REFERENCE_REGEX.test(input.trim());
}

export function parseA1Range(range: string): ParsedA1 | null {
  const trimmed = range.trim();
  if (!trimmed) {
    return null;
  }

  const split = splitSheetAndRange(trimmed);
  if (split) {
    const sheetName = parseSheetNameToken(split.sheetPart);
    if (!sheetName) {
      return null;
    }

    const bounds = parseRangeBounds(split.rangePart);
    if (!bounds) {
      return null;
    }

    return {
      sheetName,
      ...bounds,
      isFullSheet: false,
      raw: range,
    };
  }

  const bounds = parseRangeBounds(trimmed);
  if (bounds) {
    return {
      ...bounds,
      isFullSheet: false,
      raw: range,
    };
  }

  const sheetName = parseSheetNameToken(trimmed);
  if (!sheetName) {
    return null;
  }

  return {
    sheetName,
    isUnbounded: true,
    isFullSheet: true,
    raw: range,
  };
}

/**
 * Sheet name part of an A1 reference for a sheet title exactly as Google
 * reports it: quoted when needed, with any apostrophe doubled. Unlike
 * quoteSheetNameIfNeeded, it does not trim the title or read surrounding
 * apostrophes as quotes, so a title such as `'Archive'` stays that title.
 */
export function quoteSheetTitle(title: string): string {
  const needsQuotes =
    !SIMPLE_SHEET_NAME_REGEX.test(title) ||
    isBareA1LikeReference(title) ||
    looksLikeR1C1Reference(title);

  return needsQuotes ? `'${title.replace(/'/g, '\'\'')}'` : title;
}

export function quoteSheetNameIfNeeded(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return '\'\'';
  }

  const unquoted = tryUnquoteSheetName(trimmed) ?? trimmed;
  return quoteSheetTitle(unquoted);
}

/** Column letters to a 1-based index ("A" → 1, "AA" → 27); 0 when not letters. */
export function columnLetterToIndex(columnLetter: string): number {
  const normalized = columnLetter.trim().toUpperCase();
  let index = 0;
  for (const char of normalized) {
    const charCode = char.charCodeAt(0);
    if (charCode < 65 || charCode > 90) {
      return 0;
    }
    index = index * 26 + (charCode - 64);
  }
  return index;
}

/** A 1-based column index to its letters (1 → "A", 27 → "AA"); "A" for anything below 1. */
export function columnIndexToLetter(columnIndex: number): string {
  if (!Number.isFinite(columnIndex) || columnIndex <= 0) {
    return 'A';
  }

  let index = Math.trunc(columnIndex);
  let output = '';
  while (index > 0) {
    const remainder = (index - 1) % 26;
    output = String.fromCharCode(65 + remainder) + output;
    index = Math.floor((index - 1) / 26);
  }

  return output;
}

/**
 * Sheet row number of the first row in an A1 range ("Sheet1!B20:F35" → 20;
 * a column or whole-sheet range starts at row 1). Undefined when the range
 * can't be parsed, for example a named range.
 */
export function firstRowOfA1(range: string | undefined): number | undefined {
  if (range === undefined) {
    return undefined;
  }
  const parsed = parseA1Range(range);
  if (!parsed) {
    return undefined;
  }
  return parsed.startRow ?? 1;
}

export function normaliseA1Range(range: string): string {
  const trimmed = range.trim();
  if (!trimmed) {
    return trimmed;
  }

  const split = splitSheetAndRange(trimmed);
  if (split) {
    const sheetName = parseSheetNameToken(split.sheetPart);
    if (!sheetName) {
      return trimmed;
    }

    // sheetName is already unquoted, so quote the literal title: running it
    // through quoteSheetNameIfNeeded would unquote it again and turn
    // '''Archive'''!A1 into Archive!A1.
    const normalisedSheet = quoteSheetTitle(sheetName);
    const normalisedRangePart = split.rangePart.trim();
    if (!normalisedRangePart) {
      return `${normalisedSheet}!`;
    }

    return `${normalisedSheet}!${normalisedRangePart}`;
  }

  const parsed = parseA1Range(trimmed);
  if (parsed && !parsed.sheetName) {
    return trimmed;
  }

  const sheetName = parseSheetNameToken(trimmed);
  if (!sheetName) {
    return trimmed;
  }

  return quoteSheetTitle(sheetName);
}

export function isLikelyUnbounded(range: string, maxBoundedRows = 1000): boolean {
  const parsed = parseA1Range(range);
  if (!parsed) {
    return false;
  }

  if (parsed.isUnbounded) {
    return true;
  }

  const rowCount = rowCountFromA1(range);
  return rowCount !== null && rowCount > maxBoundedRows;
}

export function rowCountFromA1(range: string): number | null {
  const parsed = parseA1Range(range);
  if (!parsed || parsed.isUnbounded) {
    return null;
  }

  if (parsed.startRow === undefined || parsed.endRow === undefined) {
    return null;
  }

  const rowCount = parsed.endRow - parsed.startRow + 1;
  return rowCount > 0 ? rowCount : null;
}

/**
 * Whether Google's copy of an update's cells stays no bigger than the update.
 * Asked for the stored values, update and batch update send back every value in
 * the range Google expands the write to, which can be far wider than the values
 * given (a whole column for "A:B", or the widest row times every row for a
 * ragged write from "B8"). So the copy is asked for only when the values fill
 * their own rectangle (every row the same length, every place given a value)
 * and the range is that rectangle's start cell or exactly that rectangle: then
 * Google sends back exactly the cells written, whatever else the sheet holds.
 */
export function updateEchoFitsWrite(range: string, values: readonly (readonly unknown[])[]): boolean {
  const rows = values.length;
  const cols = values[0]?.length ?? 0;
  if (rows === 0 || cols === 0) return false;
  for (const row of values) {
    if (row.length !== cols) return false;
    // A null leaves its cell as it is, and a hole sends nothing: neither is written.
    for (let i = 0; i < cols; i++) {
      if (row[i] === null || row[i] === undefined) return false;
    }
  }
  const bounds = parseA1Range(range);
  if (!bounds || bounds.isUnbounded || !bounds.startCol || !bounds.endCol
    || bounds.startRow === undefined || bounds.endRow === undefined) {
    return false;
  }
  const width = columnLetterToIndex(bounds.endCol) - columnLetterToIndex(bounds.startCol) + 1;
  const height = bounds.endRow - bounds.startRow + 1;
  const startCell = width === 1 && height === 1;
  return startCell || (width === cols && height === rows);
}
