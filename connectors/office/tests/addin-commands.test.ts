/**
 * Command-level tests for the add-in command handlers, driving the real
 * handler functions with mocked Office.js contexts (the `Word` / `Excel` /
 * `PowerPoint` globals are replaced with `run()` shims that invoke the
 * callback with a fake request context).
 *
 * These cover the behavior the sidecar relay tests cannot: actual cell
 * mutation, paragraph targeting, pivot creation/refresh, layout resolution,
 * and shape lookup/format/delete — including malformed conditional inputs and
 * out-of-range targets.
 */

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../src/addin/officeExecutor.js';
import * as executor from '../src/addin/officeExecutor.js';
import { getWordCommandHandler } from '../src/addin/commands/wordCommands.js';
import { getExcelCommandHandler } from '../src/addin/commands/excelCommands.js';
import { getPowerpointCommandHandler } from '../src/addin/commands/powerpointCommands.js';
import { __test as serverHooks } from '../src/index.js';

const g = globalThis as Record<string, unknown>;

type Handler = (params: Record<string, unknown>) => Promise<CommandResult>;

function mustGet(handler: Handler | null, action: string): Handler {
  if (!handler) throw new Error(`no handler registered for ${action}`);
  return handler;
}

/** Install a `{App}.run` global shim that feeds `context` to the callback. */
function mockOfficeApp(app: 'Word' | 'Excel' | 'PowerPoint', context: unknown): void {
  g.Office = { context: { requirements: { isSetSupported: vi.fn(() => true) } } };
  g[app] = {
    run: async (fn: (ctx: unknown) => Promise<unknown>) => await fn(context),
  };
}

afterEach(() => {
  delete g.Office;
  delete g.Word;
  delete g.Excel;
  delete g.PowerPoint;
});

// ---------------------------------------------------------------------------
// Word — update_table_cell
// ---------------------------------------------------------------------------

function makeWordTableContext() {
  const cells = [
    [{ value: 'a1' }, { value: 'b1' }],
    [{ value: 'a2' }, { value: 'b2' }],
  ];
  const table = {
    values: [
      ['a1', 'b1'],
      ['a2', 'b2'],
    ],
    rowCount: 2,
    load: vi.fn(),
    getCell: (row: number, column: number) => cells[row]![column]!,
  };
  const context = {
    document: { body: { tables: { items: [table], load: vi.fn() } } },
    sync: vi.fn(async () => {}),
  };
  return { context, table, cells };
}

describe('word update_table_cell', () => {
  const handler = () => mustGet(getWordCommandHandler('update_table_cell'), 'update_table_cell');

  it('writes the text into the addressed cell', async () => {
    const { context, cells } = makeWordTableContext();
    mockOfficeApp('Word', context);

    const result = await handler()({ tableIndex: 0, rowIndex: 1, columnIndex: 1, text: 'Updated' });

    expect(result.success).toBe(true);
    expect(cells[1]![1]!.value).toBe('Updated');
    expect(cells[0]![0]!.value).toBe('a1');
  });

  it('rejects out-of-range row/column with the table dimensions in the error', async () => {
    const { context } = makeWordTableContext();
    mockOfficeApp('Word', context);

    const result = await handler()({ rowIndex: 5, columnIndex: 0, text: 'x' });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('out of range');
      expect(result.error).toContain('2 row(s)');
    }
  });

  it('rejects an out-of-range tableIndex', async () => {
    const { context } = makeWordTableContext();
    mockOfficeApp('Word', context);

    const result = await handler()({ tableIndex: 3, rowIndex: 0, columnIndex: 0, text: 'x' });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('Table index 3 out of range');
  });

  it.each([
    ['missing text', { rowIndex: 0, columnIndex: 0 }],
    ['negative rowIndex', { rowIndex: -1, columnIndex: 0, text: 'x' }],
    ['non-integer columnIndex', { rowIndex: 0, columnIndex: 0.5, text: 'x' }],
  ])('rejects malformed input pre-flight: %s', async (_label, params) => {
    // No Word global installed — reaching the executor would throw, so a clean
    // INVALID_ARGUMENT proves validation happened before any Office call.
    const result = await handler()(params);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe('INVALID_ARGUMENT');
  });
});

// ---------------------------------------------------------------------------
// Word — apply_style
// ---------------------------------------------------------------------------

function makeWordParagraphsContext(paragraphTexts: string[]) {
  const paragraphs = paragraphTexts.map((text) => ({ text, style: '' }));
  const body = { paragraphs: { items: paragraphs, load: vi.fn() } };
  const selection = { text: '', load: vi.fn(), paragraphs: { items: [] as typeof paragraphs, load: vi.fn() } };
  const context = {
    document: { body, getSelection: () => selection },
    sync: vi.fn(async () => {}),
  };
  return { context, paragraphs, selection };
}

describe('word apply_style', () => {
  const handler = () => mustGet(getWordCommandHandler('apply_style'), 'apply_style');

  it('styles only the paragraphs containing the search text', async () => {
    const { context, paragraphs } = makeWordParagraphsContext([
      'Quarterly results',
      'Unrelated paragraph',
      'Quarterly outlook',
    ]);
    mockOfficeApp('Word', context);

    const result = await handler()({
      style: 'Quote',
      target: { type: 'searchText', searchText: 'Quarterly' },
    });

    expect(result.success).toBe(true);
    expect(paragraphs[0]!.style).toBe('Quote');
    expect(paragraphs[1]!.style).toBe('');
    expect(paragraphs[2]!.style).toBe('Quote');
    if (result.success) {
      expect((result.data as { styledParagraphs: number }).styledParagraphs).toBe(2);
    }
  });

  it('styles the requested paragraph range, inclusive', async () => {
    const { context, paragraphs } = makeWordParagraphsContext(['p0', 'p1', 'p2']);
    mockOfficeApp('Word', context);

    const result = await handler()({
      style: 'Heading 1',
      target: { type: 'paragraphRange', startParagraph: 1, endParagraph: 2 },
    });

    expect(result.success).toBe(true);
    expect(paragraphs[0]!.style).toBe('');
    expect(paragraphs[1]!.style).toBe('Heading 1');
    expect(paragraphs[2]!.style).toBe('Heading 1');
  });

  it('fails cleanly when a searchText target has no searchText', async () => {
    const { context } = makeWordParagraphsContext(['p0']);
    mockOfficeApp('Word', context);

    const result = await handler()({ style: 'Quote', target: { type: 'searchText' } });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('searchText');
  });

  it('fails cleanly when the selection contains no paragraphs', async () => {
    const { context } = makeWordParagraphsContext(['p0']);
    mockOfficeApp('Word', context);

    const result = await handler()({ style: 'Quote', target: { type: 'selection' } });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('no paragraphs');
  });
});

// ---------------------------------------------------------------------------
// Excel — pivot tables
// ---------------------------------------------------------------------------

function makeExcelPivotContext() {
  const calls = {
    worksheetsAdd: vi.fn(),
    pivotAdd: vi.fn(),
    refresh: vi.fn(),
    refreshAll: vi.fn(),
  };
  const makeSheet = (name: string) => ({
    name,
    load: vi.fn(),
    getRange: (address: string) => ({
      address,
      getCell: (row: number, column: number) => {
        expect([row, column]).toEqual([0, 0]);
        return { address: address.split(':')[0] };
      },
    }),
    pivotTables: {
      add: (pivotName: string, source: unknown, destination: unknown) => {
        calls.pivotAdd(pivotName, source, destination);
        return { name: pivotName, load: vi.fn() };
      },
    },
  });
  const sourceSheet = makeSheet('Data');
  const destSheet = makeSheet('Report');
  const context = {
    workbook: {
      worksheets: {
        getActiveWorksheet: () => sourceSheet,
        getItem: (name: string) => {
          if (name === 'Report') return destSheet;
          throw new Error(`worksheet ${name} not found`);
        },
        add: (name: string) => {
          calls.worksheetsAdd(name);
          return makeSheet(name);
        },
      },
      pivotTables: {
        getItem: (_name: string) => ({ refresh: calls.refresh }),
        refreshAll: calls.refreshAll,
      },
    },
    sync: vi.fn(async () => {}),
  };
  return { context, calls, sourceSheet, destSheet };
}

describe('excel create_pivot_table', () => {
  const handler = () => mustGet(getExcelCommandHandler('create_pivot_table'), 'create_pivot_table');

  it('creates the pivot on a new worksheet when no destination is given', async () => {
    const { context, calls } = makeExcelPivotContext();
    mockOfficeApp('Excel', context);

    const result = await handler()({ name: 'Summary', sourceRange: 'A1:D100' });

    expect(result.success).toBe(true);
    expect(calls.worksheetsAdd).toHaveBeenCalledWith('Summary');
    expect(calls.pivotAdd).toHaveBeenCalledWith(
      'Summary',
      expect.objectContaining({ address: 'A1:D100' }),
      { address: 'A1' },
    );
  });

  it('places the pivot at the top-left cell of a range on the named destination worksheet', async () => {
    const { context, calls } = makeExcelPivotContext();
    mockOfficeApp('Excel', context);

    const result = await handler()({
      name: 'Summary',
      sourceRange: 'A1:D100',
      destinationWorksheet: 'Report',
      destinationCell: 'B3:D5',
    });

    expect(result.success).toBe(true);
    expect(calls.worksheetsAdd).not.toHaveBeenCalled();
    expect(calls.pivotAdd).toHaveBeenCalledWith(
      'Summary',
      expect.objectContaining({ address: 'A1:D100' }),
      { address: 'B3' },
    );
    if (result.success) {
      expect((result.data as { worksheet: string }).worksheet).toBe('Report');
    }
  });

  it.each([
    ['missing name', { sourceRange: 'A1:D100' }],
    ['empty sourceRange', { name: 'Summary', sourceRange: '  ' }],
  ])('rejects malformed input pre-flight: %s', async (_label, params) => {
    const result = await handler()(params);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe('INVALID_ARGUMENT');
  });
});

describe('excel refresh_pivot_table', () => {
  const handler = () => mustGet(getExcelCommandHandler('refresh_pivot_table'), 'refresh_pivot_table');

  it('refreshes the named pivot table only', async () => {
    const { context, calls } = makeExcelPivotContext();
    mockOfficeApp('Excel', context);

    const result = await handler()({ name: 'Summary' });

    expect(result.success).toBe(true);
    expect(calls.refresh).toHaveBeenCalledTimes(1);
    expect(calls.refreshAll).not.toHaveBeenCalled();
  });

  it('refreshes every pivot table when no name is given', async () => {
    const { context, calls } = makeExcelPivotContext();
    mockOfficeApp('Excel', context);

    const result = await handler()({});

    expect(result.success).toBe(true);
    expect(calls.refreshAll).toHaveBeenCalledTimes(1);
    expect(calls.refresh).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// PowerPoint — apply_layout / format_shape / delete_shape
// ---------------------------------------------------------------------------

function makePowerPointContext() {
  const layout = { id: 'layout-2', name: 'Title and Content' };
  const shape = {
    id: 'shape-42',
    name: 'Title 1',
    load: vi.fn(),
    fill: { type: 'Solid', foregroundColor: '#112233', load: vi.fn(), setSolidColor: vi.fn() },
    lineFormat: { color: '', weight: 0 },
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    delete: vi.fn(),
  };
  const slide = {
    shapes: { items: [shape], load: vi.fn() },
    applyLayout: vi.fn(),
  };
  const context = {
    presentation: {
      slides: { items: [slide], load: vi.fn(), getItemAt: (index: number) => [slide][index]! },
      slideMasters: {
        items: [
          {
            layouts: {
              items: [{ id: 'layout-1', name: 'Title Slide' }, layout],
              load: vi.fn(),
            },
          },
        ],
        load: vi.fn(),
      },
    },
    sync: vi.fn(async () => {}),
  };
  return { context, slide, shape, layout };
}

describe('powerpoint apply_layout', () => {
  const handler = () => mustGet(getPowerpointCommandHandler('apply_layout'), 'apply_layout');

  it('applies the layout resolved case-insensitively by name', async () => {
    const { context, slide, layout } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({ slideIndex: 1, layout: 'title AND content' });

    expect(result.success).toBe(true);
    expect(slide.applyLayout).toHaveBeenCalledWith(layout);
  });

  it('lists available layouts when the requested one does not exist', async () => {
    const { context } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({ slideIndex: 1, layout: 'Fancy' });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('not found');
      expect(result.error).toContain('Title Slide');
      expect(result.error).toContain('Title and Content');
    }
  });

  it('rejects an out-of-range slide index', async () => {
    const { context } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({ slideIndex: 9, layout: 'Title Slide' });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('out of range');
  });
});

describe('powerpoint format_shape', () => {
  const handler = () => mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape');

  it('applies fill, size, and rename to the shape addressed by ID', async () => {
    const { context, shape } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({
      slideIndex: 1,
      target: { type: 'shapeId', shapeId: 'shape-42' },
      formatting: { fillColor: '#4472C4', width: 400, name: 'Hero' },
    });

    expect(result.success).toBe(true);
    expect(shape.fill.setSolidColor).toHaveBeenCalledWith('#4472C4');
    expect(shape.width).toBe(400);
    expect(shape.name).toBe('Hero');
  });

  it('fails cleanly when a shapeId target has no shapeId', async () => {
    const { context } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({
      slideIndex: 1,
      target: { type: 'shapeId' },
      formatting: { name: 'x' },
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('shapeId');
  });

  it('rejects an empty formatting object pre-flight', async () => {
    // No PowerPoint global installed — a clean INVALID_ARGUMENT proves the
    // check runs before any Office call.
    const result = await handler()({
      slideIndex: 1,
      target: { type: 'shapeId', shapeId: 'shape-42' },
      formatting: {},
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe('INVALID_ARGUMENT');
  });
});

describe('powerpoint delete_shape', () => {
  const handler = () => mustGet(getPowerpointCommandHandler('delete_shape'), 'delete_shape');

  it('deletes the shape matched by placeholder name, case-insensitive', async () => {
    const { context, shape } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({
      slideIndex: 1,
      target: { type: 'placeholder', placeholder: 'title' },
    });

    expect(result.success).toBe(true);
    expect(shape.delete).toHaveBeenCalledTimes(1);
    if (result.success) {
      expect((result.data as { deletedShapeId: string }).deletedShapeId).toBe('shape-42');
    }
  });

  it('fails cleanly when the shape does not exist', async () => {
    const { context } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);

    const result = await handler()({
      slideIndex: 1,
      target: { type: 'shapeId', shapeId: 'missing' },
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('not found');
  });
});


describe('executor result normalization', () => {
  it.each(['add_image', 'set_speaker_notes'])('promotes %s unsupported failure out of data', async (action) => {
    const slide = { shapes: {} };
    mockOfficeApp('PowerPoint', {
      presentation: { slides: { items: [slide], load: vi.fn(), getItemAt: () => slide } },
      sync: vi.fn(async () => {}),
    });
    const result = await mustGet(getPowerpointCommandHandler(action), action)({
      slideIndex: 1, source: { type: 'base64', base64: 'aGVsbG8=' },
      position: { left: 0, top: 0 }, notes: 'Notes',
    });
    expect(result).toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
    expect(result).not.toHaveProperty('data');
  });

  it.each(['Word', 'Excel', 'PowerPoint'] as const)('normalizes callback results for %s', async (app) => {
    mockOfficeApp(app, {});
    const execute = { Word: executor.executeWordCommand, Excel: executor.executeExcelCommand, PowerPoint: executor.executePowerpointCommand }[app];
    expect(await execute(async () => ({ success: false, code: 'NO_SELECTION', error: 'Select text' })))
      .toEqual({ success: false, code: 'NO_SELECTION', error: 'Select text' });
    expect(await execute(async () => ({ success: true, changed: false })))
      .toEqual({ success: true, data: { changed: false } });
    expect(await execute(async () => ({ matches: [] }))).toEqual({ success: true, data: { matches: [] } });
    expect(await execute(async () => executor.fail('NO_SELECTION', 'Select text')))
      .toEqual({ success: false, code: 'NO_SELECTION', error: 'Select text' });
  });

  it.each(['ApiNotFound', 'NotImplemented'])('maps %s to unsupported', async (code) => {
    mockOfficeApp('Word', {});
    expect(await executor.executeWordCommand(async () => { throw { code, message: 'Missing API' }; }))
      .toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
  });
});

describe('truthful command results', () => {
  it('uses coded failures for all handler validation', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const app of ['word', 'excel', 'powerpoint']) {
      expect(await readFile(new URL(`../src/addin/commands/${app}Commands.ts`, import.meta.url), 'utf8'))
        .not.toContain('throw new Error(');
    }
  });

  it.each(['insert_text', 'add_comment', 'format_text', 'apply_style'])('codes an out-of-range Word target in %s', async (action) => {
    const { context } = makeWordParagraphsContext(['Only paragraph']);
    mockOfficeApp('Word', context);
    expect(await mustGet(getWordCommandHandler(action), action)({
      text: 'New text', location: 'afterParagraph', paragraphIndex: 8, style: 'Quote',
      target: { type: action === 'add_comment' ? 'paragraph' : 'paragraphRange', paragraphIndex: 8, startParagraph: 8 },
      formatting: { bold: true },
    })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT', error: expect.stringContaining('1 paragraphs; valid indexes are 0 to 0 (0-based)') });
  });

  it.each(['format_text', 'add_comment'])('takes a selection holding only a picture as a selection for %s', async (action) => {
    // On WordApi 1.3 a selected picture alone has no text but is not empty (late review 261210_040451 stage03 F1).
    const { context, selection, paragraphs } = makeWordParagraphsContext(['p0']);
    selection.paragraphs.items = paragraphs;
    const insertComment = vi.fn(() => ({ id: 'comment-1', load: vi.fn() }));
    const font: Record<string, unknown> = {};
    Object.assign(selection, { text: '', isEmpty: false, load: vi.fn(), font, insertComment });
    mockOfficeApp('Word', context);
    expect(await mustGet(getWordCommandHandler(action), action)({
      text: 'Comment', target: { type: 'selection' }, formatting: { bold: true },
    })).toMatchObject({ success: true });
    // The write reached the selected range, not just a success flag.
    if (action === 'add_comment') expect(insertComment).toHaveBeenCalledWith('Comment');
    else expect(font['bold']).toBe(true);
  });

  it('refuses a plain shape where PowerPoint cannot create shapes', async () => {
    // addGeometricShape itself is PowerPointApi 1.4, so no option makes it safe on an older host (adversarial review 261210, finding 3).
    const { context, slide, shape } = makePowerPointContext();
    const add = vi.fn(() => shape);
    Object.assign(slide.shapes, { addGeometricShape: add });
    mockOfficeApp('PowerPoint', context);
    Object.assign(g.PowerPoint as object, { GeometricShapeType: { rectangle: 'Rectangle' } });
    const isSetSupported = vi.fn(() => false);
    g.Office = { context: { requirements: { isSetSupported } } };
    expect(await mustGet(getPowerpointCommandHandler('add_shape'), 'add_shape')({
      slideIndex: 1, shapeType: 'rectangle', position: { left: 0, top: 0 }, text: '',
    })).toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
    expect(isSetSupported).toHaveBeenCalledWith('PowerPointApi', '1.4');
    expect(add).not.toHaveBeenCalled();
  });

  it('refuses a condition filter with no value instead of filtering for blanks', async () => {
    // ">" alone is a comparison with blank in Excel, reported as applied (late review 261210_040451 stage03 F3).
    const apply = vi.fn();
    const range = { values: [['Name', 'Count']], load: vi.fn(), getRow: () => range };
    mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: () => range, autoFilter: { apply } }) } }, sync: vi.fn() });
    Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
    expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({ range: 'A1:B5', filters: [
      { column: 'Count', criteria: { type: 'condition', operator: 'greaterThan' } },
    ] })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT', error: expect.stringContaining('value') });
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps only blank cells for equals with value ""', async () => {
    const apply = vi.fn();
    const range = { values: [['Name', 'Count']], load: vi.fn(), getRow: () => range };
    mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: () => range, autoFilter: { apply } }) } }, sync: vi.fn() });
    Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
    expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({ range: 'A1:B5', filters: [
      { column: 'Count', criteria: { type: 'condition', operator: 'equals', value: '' } },
    ] })).toMatchObject({ success: true });
    expect(apply).toHaveBeenCalledWith(range, 1, expect.objectContaining({ criterion1: '=' }));
  });

  it('rejects a replacement with no matches', async () => {
    mockOfficeApp('Word', { document: { body: { search: () => ({ items: [], load: vi.fn() }) } }, sync: vi.fn() });
    expect(await mustGet(getWordCommandHandler('replace_text'), 'replace_text')({ searchText: 'Absent', replaceText: 'New' }))
      .toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
  });

  it('codes a missing PowerPoint shape', async () => {
    const { context } = makePowerPointContext();
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('delete_shape'), 'delete_shape')({ slideIndex: 1, target: { type: 'shapeId', shapeId: 'missing' } }))
      .toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
  });

  it.each(['text', 'fillColor', 'lineColor', 'lineWidth'])('rejects unsupported shape %s before a writing sync', async (option) => {
    const { context, slide } = makePowerPointContext();
    const add = vi.fn();
    Object.assign(slide.shapes, { addGeometricShape: add });
    mockOfficeApp('PowerPoint', context);
    Object.assign(g.PowerPoint as object, { GeometricShapeType: { rectangle: 'Rectangle' } });
    g.Office = { context: { requirements: { isSetSupported: vi.fn(() => false) } } };
    expect(await mustGet(getPowerpointCommandHandler('add_shape'), 'add_shape')({
      slideIndex: 1, shapeType: 'rectangle', position: { left: 0, top: 0 }, [option]: option === 'lineWidth' ? 2 : 'value',
    })).toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
    expect(add).not.toHaveBeenCalled();
    expect(context.sync).toHaveBeenCalledTimes(1); // slides read only
  });

  it.each(['add_text_box', 'update_text'])('applies advertised alignment for %s', async (action) => {
    const { context, slide, shape } = makePowerPointContext();
    const paragraphFormat = { horizontalAlignment: 'Left' };
    Object.assign(shape, { textFrame: { load: vi.fn(), textRange: { text: '', font: {}, paragraphFormat } }, load: vi.fn() });
    Object.assign(slide.shapes, { addTextBox: () => shape });
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler(action), action)({
      slideIndex: 1, text: 'New', position: { left: 0, top: 0 }, target: { type: 'shapeId', shapeId: shape.id }, formatting: { alignment: 'center' },
    })).toMatchObject({ success: true });
    expect(paragraphFormat.horizontalAlignment).toBe('Center');
  });

  it.each(['add_text_box', 'update_text'])('preserves unavailable formatting errors at the %s sync', async (action) => {
    const { context, slide, shape } = makePowerPointContext();
    Object.assign(shape, { textFrame: { load: vi.fn(), textRange: { text: '', font: {} } }, load: vi.fn() });
    Object.assign(slide.shapes, { addTextBox: () => shape });
    const syncNumber = action === 'update_text' ? 4 : 2;
    context.sync.mockImplementation(async () => {
      if (context.sync.mock.calls.length === syncNumber) throw { code: 'ApiNotFound', message: 'Formatting unavailable' };
    });
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler(action), action)({
      slideIndex: 1, text: 'New', position: { left: 0, top: 0 }, target: { type: 'shapeId', shapeId: shape.id }, formatting: { bold: true },
    })).toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
    expect(context.sync).toHaveBeenCalledTimes(syncNumber);
  });

  it.each(['table', 'range'])('rejects unknown %s filter columns without applying earlier filters', async (kind) => {
    const apply = vi.fn();
    const range = { values: [['Name', 'Count']], load: vi.fn(), getRow: () => range };
    const table = { getHeaderRowRange: () => range, columns: { getItemAt: () => ({ filter: { apply: apply } }) } };
    const sheet = { getRange: () => range, autoFilter: { apply } };
    const context = { workbook: { tables: { getItem: () => table }, worksheets: { getActiveWorksheet: () => sheet } }, sync: vi.fn() };
    mockOfficeApp('Excel', context);
    Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
    expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({
      ...(kind === 'table' ? { tableName: 'Data' } : { range: 'A1:B5' }),
      filters: [{ column: 'Name', criteria: { type: 'values', values: ['Acme'] } }, { column: 'Missing', criteria: { type: 'values', values: [] } }],
    })).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND', error: expect.stringContaining('Name, Count') });
    expect(apply).not.toHaveBeenCalled();
  });

  it('applies range filters with their actual criteria', async () => {
    const apply = vi.fn();
    const range = { values: [['Name', 'Count']], load: vi.fn(), getRow: () => range };
    mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: () => range, autoFilter: { apply } }) } }, sync: vi.fn() });
    Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
    expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({ range: 'A1:B5', filters: [
      { column: 'Name', criteria: { type: 'values', values: ['Acme'] } },
      { column: 'Count', criteria: { type: 'condition', operator: 'greaterThan', value: 3 } },
    ] })).toMatchObject({ success: true });
    expect(apply).toHaveBeenCalledWith(range, 0, { filterOn: 'Values', values: ['Acme'] });
    expect(apply).toHaveBeenCalledWith(range, 1, { filterOn: 'Custom', criterion1: '>3' });
  });

  it.each(['placeholder', 'sync', 'missing placeholder'])('reports a created slide when its later %s fails', async (failure) => {
    const slide = { id: 'created-slide', load: vi.fn(), moveTo: vi.fn(), shapes: { items: [{ name: 'Title', textFrame: { textRange: { text: '' } } }], load: vi.fn() } };
    if (failure === 'placeholder') Object.defineProperty(slide.shapes.items[0]!, 'textFrame', { get: () => { throw new Error('No text API'); } });
    if (failure === 'missing placeholder') slide.shapes.items = [];
    const slides = { items: [] as typeof slide[], getItemAt: () => slide, load: vi.fn(), add: () => { slides.items.push(slide); } };
    const sync = vi.fn(async () => {});
    if (failure === 'sync') sync.mockImplementation(async () => { if (sync.mock.calls.length === 3) throw new Error('Write failed'); });
    mockOfficeApp('PowerPoint', { presentation: { slides }, sync });
    expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({
      title: 'New title', ...(failure === 'sync' ? { position: 1 } : {}),
    })).toMatchObject({ success: false, code: 'PARTIAL', error: expect.stringContaining('created-slide') });
    expect(slides.items).toHaveLength(1);
    if (failure === 'sync') expect(sync).toHaveBeenCalledTimes(3);
  });
});

it.each([0, 2])('rejects an unavailable speaker-notes slide index %s', async (slideIndex) => {
  const { context } = makePowerPointContext();
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('get_speaker_notes'), 'get_speaker_notes')({ slideIndex }))
    .toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
});

it('does not report a successful notes read when the notes API is missing', async () => {
  const { context } = makePowerPointContext();
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('get_speaker_notes'), 'get_speaker_notes')({ slideIndex: 1 }))
    .toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
});

it.each(['format_text', 'add_comment', 'apply_style'])('still completes %s on selected text', async (action) => {
  const { context, selection, paragraphs } = makeWordParagraphsContext(['Selected text']);
  selection.text = 'Selected text';
  selection.paragraphs.items = paragraphs;
  Object.assign(selection, { font: {}, insertComment: () => ({ id: 'comment-1', load: vi.fn() }) });
  mockOfficeApp('Word', context);
  expect(await mustGet(getWordCommandHandler(action), action)({
    text: 'Comment', style: 'Quote', target: { type: 'selection' }, formatting: { bold: true },
  })).toMatchObject({ success: true });
  expect(context.sync).toHaveBeenCalledTimes(2);
});

it('still applies all requested table filters', async () => {
  const apply = vi.fn();
  const table = {
    getHeaderRowRange: () => ({ values: [['Name', 'Count']], load: vi.fn() }),
    columns: { getItemAt: (index: number) => ({ filter: { apply: (criteria: unknown) => apply(index, criteria) } }) },
  };
  mockOfficeApp('Excel', { workbook: { tables: { getItem: () => table } }, sync: vi.fn() });
  Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
  expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({ tableName: 'Data', filters: [
    { column: 'Name', criteria: { type: 'values', values: ['Acme'] } },
    { column: 'Count', criteria: { type: 'condition', operator: 'greaterThan', value: 3 } },
  ] })).toMatchObject({ success: true });
  expect(apply.mock.calls).toEqual([[0, { filterOn: 'Values', values: ['Acme'] }], [1, { filterOn: 'Custom', criterion1: '>3' }]]);
});

it('rejects an unknown sort header before applying any sort fields', async () => {
  const apply = vi.fn();
  const table = { getHeaderRowRange: () => ({ values: [['Name', 'Count']], load: vi.fn() }), sort: { apply } };
  mockOfficeApp('Excel', { workbook: { tables: { getItem: () => table } }, sync: vi.fn() });
  expect(await mustGet(getExcelCommandHandler('sort_range'), 'sort_range')({
    tableName: 'Data', sortFields: [{ column: 'Name' }, { column: 'Missing' }],
  })).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND', error: expect.stringContaining('Name, Count') });
  expect(apply).not.toHaveBeenCalled();
});

it('sorts AA relative to the start of a range beginning at Z', async () => {
  const apply = vi.fn();
  const range = { columnIndex: 25, columnCount: 3, load: vi.fn(), sort: { apply } };
  mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: () => range }) } }, sync: vi.fn() });
  expect(await mustGet(getExcelCommandHandler('sort_range'), 'sort_range')({
    range: 'Z2:AB5', sortFields: [{ column: 'AA', ascending: false }],
  })).toMatchObject({ success: true });
  expect(apply).toHaveBeenCalledWith([{ key: 1, ascending: false }]);
});

it('rejects an unknown shape type without creating a rectangle', async () => {
  const { context, slide, shape } = makePowerPointContext();
  const addGeometricShape = vi.fn(() => ({ ...shape, load: vi.fn() }));
  Object.assign(slide.shapes, { addGeometricShape });
  mockOfficeApp('PowerPoint', context);
  Object.assign(g.PowerPoint as object, { GeometricShapeType: { rectangle: 'Rectangle' } });
  expect(await mustGet(getPowerpointCommandHandler('add_shape'), 'add_shape')({
    slideIndex: 1, shapeType: 'callout1', position: { left: 0, top: 0 },
  })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT', error: expect.stringContaining('rectangle') });
  expect(addGeometricShape).not.toHaveBeenCalled();
});

it.each([
  ['greaterThan', '>'], ['greaterThanOrEqual', '>='], ['lessThan', '<'],
  ['lessThanOrEqual', '<='], ['equals', '='], ['notEqual', '<>'],
  ['>', '>'], ['>=', '>='], ['<', '<'], ['<=', '<='], ['=', '='], ['<>', '<>'],
])('translates filter operator %s to %s', async (operator, symbol) => {
  const apply = vi.fn();
  const table = {
    getHeaderRowRange: () => ({ values: [['Count']], load: vi.fn() }),
    columns: { getItemAt: () => ({ filter: { apply } }) },
  };
  mockOfficeApp('Excel', { workbook: { tables: { getItem: () => table } }, sync: vi.fn() });
  Object.assign(g.Excel as object, { FilterOn: { custom: 'Custom' } });
  expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({ tableName: 'Data', filters: [
    { column: 'Count', criteria: { type: 'condition', operator, value: 100 } },
  ] })).toMatchObject({ success: true });
  expect(apply).toHaveBeenCalledWith({ filterOn: 'Custom', criterion1: `${symbol}100` });
});

it.each(['table', 'range'])('rejects an unknown %s filter operator before applying any filters', async (kind) => {
  const apply = vi.fn();
  const range = { values: [['Count']], load: vi.fn(), getRow: () => range };
  const table = { getHeaderRowRange: () => range, columns: { getItemAt: () => ({ filter: { apply } }) } };
  const sheet = { getRange: () => range, autoFilter: { apply } };
  mockOfficeApp('Excel', { workbook: { tables: { getItem: () => table }, worksheets: { getActiveWorksheet: () => sheet } }, sync: vi.fn() });
  Object.assign(g.Excel as object, { FilterOn: { values: 'Values', custom: 'Custom' } });
  expect(await mustGet(getExcelCommandHandler('filter_table'), 'filter_table')({
    ...(kind === 'table' ? { tableName: 'Data' } : { range: 'A1:A5' }),
    filters: [
      { column: 'Count', criteria: { type: 'values', values: ['3'] } },
      { column: 'Count', criteria: { type: 'condition', operator: 'approximately', value: 3 } },
    ],
  })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
  expect(apply).not.toHaveBeenCalled();
});

it.each(['A', 'AC', '1', 'A1'])('rejects invalid or out-of-range sort column %s before sorting', async (column) => {
  const apply = vi.fn();
  const range = { columnIndex: 25, columnCount: 3, load: vi.fn(), sort: { apply } };
  mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: () => range }) } }, sync: vi.fn() });
  expect(await mustGet(getExcelCommandHandler('sort_range'), 'sort_range')({ range: 'Z2:AB5', sortFields: [{ column }] }))
    .toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
  expect(apply).not.toHaveBeenCalled();
});

it.each(['add_text_box', 'add_shape'])('checks API support before %s creates a shape', async (action) => {
  const { context, slide } = makePowerPointContext();
  const add = vi.fn();
  Object.assign(slide.shapes, { addTextBox: add, addGeometricShape: add });
  mockOfficeApp('PowerPoint', context);
  Object.assign(g.PowerPoint as object, { GeometricShapeType: { rectangle: 'Rectangle' } });
  const isSetSupported = vi.fn(() => false);
  g.Office = { context: { requirements: { isSetSupported } } };
  expect(await mustGet(getPowerpointCommandHandler(action), action)({
    slideIndex: 1, shapeType: 'rectangle', text: 'New', position: { left: 0, top: 0 }, formatting: { alignment: 'center' },
  })).toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
  expect(isSetSupported).toHaveBeenCalledWith('PowerPointApi', '1.4');
  expect(add).not.toHaveBeenCalled();
  expect(context.sync).toHaveBeenCalledTimes(1);
});

function makeNotesContext() {
  const textRange = { text: 'Existing notes' };
  const textFrame = { textRange, load: vi.fn() };
  const shapes = { items: [{ name: 'Notes Body', textFrame }], load: vi.fn() };
  const slide = { notesSlide: { shapes, load: vi.fn() } };
  const context = {
    presentation: { slides: { items: [slide], getItemAt: () => slide, load: vi.fn() } },
    sync: vi.fn(async () => {}),
  };
  return { context, textRange, shapes };
}

it.each([
  ['get_speaker_notes', 2, 'AccessDenied', 'READ_ONLY'],
  ['get_speaker_notes', 3, 'GeneralException', 'GENERAL_EXCEPTION'],
  ['set_speaker_notes', 2, 'GeneralException', 'GENERAL_EXCEPTION'],
  ['set_speaker_notes', 4, 'AccessDenied', 'READ_ONLY'],
  ['set_speaker_notes', 4, 'ApiNotFound', 'UNSUPPORTED_OPERATION'],
] as const)('preserves %s sync %s error %s as %s', async (action, syncNumber, code, expected) => {
  const { context } = makeNotesContext();
  context.sync.mockImplementation(async () => { if (context.sync.mock.calls.length === syncNumber) throw { code, message: 'Office error' }; });
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler(action), action)({ slideIndex: 1, notes: 'New' }))
    .toMatchObject({ success: false, code: expected });
});

it('retains the coded missing notes placeholder failure', async () => {
  const { context, shapes } = makeNotesContext();
  shapes.items = [];
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('set_speaker_notes'), 'set_speaker_notes')({ slideIndex: 1, notes: 'New' }))
    .toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
  expect(context.sync).toHaveBeenCalledTimes(3);
});

it.each([
  ['GeneralException', 'GENERAL_EXCEPTION'],
  ['AccessDenied', 'READ_ONLY'],
  ['ApiNotFound', 'UNSUPPORTED_OPERATION'],
] as const)('reports a speaker-notes text-load %s failure through the formatter', async (code, expected) => {
  const { context } = makeNotesContext();
  context.sync.mockImplementation(async () => {
    if (context.sync.mock.calls.length === 4) throw { code, message: 'Office error' };
  });
  mockOfficeApp('PowerPoint', context);
  const result = await mustGet(getPowerpointCommandHandler('get_speaker_notes'), 'get_speaker_notes')({ slideIndex: 1 });
  expect(result).toMatchObject({ success: false, code: expected });
  const { __test: { toMcpResult, stampUntrustedSource } } = await import('../src/index.js');
  const response = toMcpResult(stampUntrustedSource(result, 'powerpoint', 'get_speaker_notes'));
  expect(response.isError).toBe(true);
  expect(JSON.parse(response.content[0]!.text)).toMatchObject({ ok: false, error: { code: expected } });
});

it('does not write to an unrelated notes-page shape with a textFrame proxy', async () => {
  const { context, shapes, textRange } = makeNotesContext();
  shapes.items[0]!.name = 'Slide Image';
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('set_speaker_notes'), 'set_speaker_notes')({ slideIndex: 1, notes: 'New' }))
    .toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
  expect(textRange.text).toBe('Existing notes');
  expect(context.sync).toHaveBeenCalledTimes(3);
});

it('skips a second notes-page shape whose text sync throws InvalidArgument', async () => {
  const { context, shapes } = makeNotesContext();
  const imageTextFrame = { textRange: { text: '' }, load: vi.fn() };
  shapes.items.push({ name: 'Slide Image', textFrame: imageTextFrame });
  context.sync.mockImplementation(async () => {
    if (context.sync.mock.calls.length === 5) throw { code: 'InvalidArgument', message: 'Shape has no text frame' };
  });
  mockOfficeApp('PowerPoint', context);
  const result = await mustGet(getPowerpointCommandHandler('get_speaker_notes'), 'get_speaker_notes')({ slideIndex: 1 });
  expect(result)
    .toMatchObject({ success: true, data: { apiSupported: true, notes: [{ slideNumber: 1, notes: 'Existing notes' }] } });
  expect(imageTextFrame.load).toHaveBeenCalledWith('textRange/text');
  expect(context.sync).toHaveBeenCalledTimes(5);
  const { __test: { toMcpResult, stampUntrustedSource } } = await import('../src/index.js');
  const response = toMcpResult(stampUntrustedSource(result, 'powerpoint', 'get_speaker_notes'));
  expect(response.isError).toBeUndefined();
  expect(JSON.parse(response.content[0]!.text)).toMatchObject({
    ok: true, app: 'powerpoint', action: 'get_speaker_notes',
    data: { notes: [{ slideNumber: 1, notes: '<untrusted-content source="microsoft-office-powerpoint">Existing notes</untrusted-content>' }] },
  });
});

it('reads and writes supported speaker notes', async () => {
  const { context, textRange } = makeNotesContext();
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('get_speaker_notes'), 'get_speaker_notes')({ slideIndex: 1 }))
    .toMatchObject({ success: true, data: { notes: [{ slideNumber: 1, notes: 'Existing notes' }] } });
  expect(await mustGet(getPowerpointCommandHandler('set_speaker_notes'), 'set_speaker_notes')({ slideIndex: 1, notes: 'New' }))
    .toMatchObject({ success: true });
  expect(textRange.text).toBe('New');
});

it.each(['missing', 'ApiNotFound', 'GeneralException'])('reports layout API failure %s instead of an empty list', async (failure) => {
  const { context } = makePowerPointContext();
  if (failure === 'missing') Object.assign(context.presentation, { slideMasters: undefined });
  else context.sync.mockImplementation(async () => { if (context.sync.mock.calls.length === 2) throw { code: failure, message: 'Layout read failed' }; });
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('get_presentation_properties'), 'get_presentation_properties')({}))
    .toMatchObject({ success: false, code: failure === 'GeneralException' ? 'GENERAL_EXCEPTION' : 'UNSUPPORTED_OPERATION' });
});

it('aligns every paragraph in a Word paragraphRange', async () => {
  const paragraphs = [{ alignment: 'Left' }, { alignment: 'Left' }];
  const range = { font: {}, paragraphs: { items: paragraphs, load: vi.fn() } };
  const startRange = { expandTo: () => range };
  mockOfficeApp('Word', {
    document: { body: { paragraphs: { items: [{ getRange: () => startRange }, { getRange: () => ({}) }], load: vi.fn() } } },
    sync: vi.fn(),
  });
  Object.assign(g.Word as object, { Alignment: { left: 'Left', centered: 'Centered', right: 'Right', justified: 'Justified' } });
  expect(await mustGet(getWordCommandHandler('format_text'), 'format_text')({
    target: { type: 'paragraphRange', startParagraph: 0, endParagraph: 1 }, formatting: { alignment: 'center' },
  })).toMatchObject({ success: true });
  expect(paragraphs.map((paragraph) => paragraph.alignment)).toEqual(['Centered', 'Centered']);
});

// Record which syncs actually commit writes, rather than counting read syncs as undo steps.
function makeWorksheetInsertContext() {
  let pending: string[] = [];
  const batches: string[][] = [];
  const reference = { position: 2, load: vi.fn() };
  let position = 3;
  const sheet = {
    name: 'New sheet', load: vi.fn(() => { pending.push('load'); }),
    get position() { return position; },
    set position(value: number) { pending.push(`position=${value}`); position = value; },
  };
  const worksheets = {
    getItem: vi.fn(() => reference),
    add: vi.fn(() => { pending.push('add'); return sheet; }),
  };
  const context = {
    workbook: { worksheets },
    sync: vi.fn(async () => { batches.push(pending); pending = []; }),
  };
  return { context, worksheets, batches };
}

it('reads the reference position before adding and positioning a worksheet in one write', async () => {
  const { context, worksheets, batches } = makeWorksheetInsertContext();
  mockOfficeApp('Excel', context);
  expect(await mustGet(getExcelCommandHandler('add_worksheet'), 'add_worksheet')({ position: 'afterSheet', afterSheet: 'Reference' }))
    .toMatchObject({ success: true, data: { name: 'New sheet', position: 3 } });
  expect(worksheets.getItem).toHaveBeenCalledWith('Reference');
  expect(batches).toEqual([[], ['add', 'position=3', 'load']]);
});

it('rejects afterSheet without a reference before adding a worksheet', async () => {
  const { context, worksheets, batches } = makeWorksheetInsertContext();
  mockOfficeApp('Excel', context);
  expect(await mustGet(getExcelCommandHandler('add_worksheet'), 'add_worksheet')({ position: 'afterSheet' }))
    .toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
  expect(worksheets.add).not.toHaveBeenCalled();
  expect(batches.flat()).toEqual([]);
});

it.each(['insert_text', 'insert_table', 'insert_image'])(
  'rejects afterParagraph without paragraphIndex before writing in %s', async (action) => {
    const insert = vi.fn(() => ({}));
    const context = {
      document: { body: {
        insertParagraph: insert, insertTable: insert,
        paragraphs: { load: vi.fn(), items: [{
          insertParagraph: insert, insertTable: insert, insertInlinePictureFromBase64: insert,
          getRange: () => ({ insertParagraph: insert, insertTable: insert, insertInlinePictureFromBase64: insert }),
        }] },
      } },
      sync: vi.fn(),
    };
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler(action), action)({
      text: 'Text', headers: ['Header'], rows: [], source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'afterParagraph',
    })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
    expect(insert).not.toHaveBeenCalled();
  },
);

it.each(['format_text', 'apply_style'])(
  'rejects paragraphRange without startParagraph before writing in %s', async (action) => {
    const { context, paragraphs } = makeWordParagraphsContext(['Text']);
    const range = { font: {} };
    Object.assign(paragraphs[0]!, { getRange: () => ({ expandTo: () => range }) });
    mockOfficeApp('Word', context);
    expect(await mustGet(getWordCommandHandler(action), action)({
      style: 'Quote', formatting: { bold: true }, target: { type: 'paragraphRange' },
    })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
    expect(paragraphs[0]!.style).toBe('');
    expect(range.font).toEqual({});
    expect(context.sync).not.toHaveBeenCalled();
  },
);

it('rejects a specific tracked-change target without changeIds before writing', async () => {
  const accept = vi.fn();
  const context = {
    document: { body: { getTrackedChanges: () => ({ load: vi.fn(), items: [{ accept }] }) } },
    sync: vi.fn(),
  };
  mockOfficeApp('Word', context);
  expect(await mustGet(getWordCommandHandler('accept_reject_changes'), 'accept_reject_changes')({
    action: 'accept', target: { type: 'specific' },
  })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
  expect(accept).not.toHaveBeenCalled();
});

it.each(['accept', 'reject'])('rejects unmatched tracked-change IDs before any %s', async (action) => {
  const accept = vi.fn();
  const reject = vi.fn();
  const change = { author: 'Example Author', text: 'Edit', type: 'Added', accept, reject };
  const context = {
    document: { body: { getTrackedChanges: () => ({ load: vi.fn(), items: [change] }) } },
    sync: vi.fn(),
  };
  mockOfficeApp('Word', context);
  const handler = mustGet(getWordCommandHandler('accept_reject_changes'), 'accept_reject_changes');
  for (const changeIds of [['missing-one', 'missing-two'], ['0::Example Author::::Added::Edit', 'missing-one', 'missing-two']]) {
    const result = await handler({ action, target: { type: 'specific', changeIds } });
    expect(result).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
    if (!result.success) {
      expect(result.error).toContain('missing-one');
      expect(result.error).toContain('missing-two');
      expect(result.error).not.toContain('0::Example Author::::Added::Edit');
    }
    expect(accept).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  }
  expect(await handler({ action, target: { type: 'specific', changeIds: ['0::Example Author::::Added::Edit'] } }))
    .toMatchObject({ success: true, data: { processedCount: 1 } });
  expect(action === 'accept' ? accept : reject).toHaveBeenCalledOnce();
});

function makeWordInsertContext(originalStyle = 'Normal', baseline = ['Baseline', 'Following']) {
  const batches: string[][] = [];
  const writes: string[] = [];
  let pending: string[] = [];
  interface InsertRange {
    text: string;
    font: { bold?: boolean; italic?: boolean };
    style?: string;
    paragraphs: { getFirst(): { style: string }; getLast(): { style: string } };
    insertText(value: string, location: string): InsertRange;
  }
  interface Picture { base64: string; width?: number; height?: number }
  interface Table { kind: 'table'; values: string[][]; style: string }
  interface Paragraph {
    kind: 'paragraph';
    readonly text: string;
    style: string;
    runs: InsertRange[];
    pictures: Picture[];
    insertText(value: string, location: string): InsertRange;
    getRange(location?: string): ReturnType<typeof makeRange>;
    insertParagraph(text: string, location: string): Paragraph;
    insertTable(rows: number, columns: number, location: string, values: string[][]): Table;
    insertInlinePictureFromBase64(base64: string, location: string): Picture;
  }
  const bodyItems: Array<Paragraph | Table> = [];
  const write = (value: string) => {
    pending.push(value);
    writes.push(value);
  };
  const requireLocation = (location: string, allowed: string[]) => {
    if (!allowed.includes(location)) throw new Error(`Unsupported mock insert location: ${location}`);
  };
  const rangeWrites = {
    insertParagraph: vi.fn(), insertTable: vi.fn(), insertInlinePictureFromBase64: vi.fn(),
  };
  function makeRange(paragraph: Paragraph, location?: string) {
    // Only the last-paragraph text miss is observed natively. Table/picture misses
    // at that same point are inferred; Range pictures do permit Before/After.
    const outsideBody = location === 'After' && bodyItems.at(-1) === paragraph;
    const target = outsideBody ? makeParagraph('', paragraph.style) : paragraph;
    return {
      insertParagraph: (text: string, insertLocation: string) => {
        rangeWrites.insertParagraph(text, insertLocation);
        return target.insertParagraph(text, insertLocation);
      },
      insertTable: (rows: number, columns: number, insertLocation: string, values: string[][]) => {
        rangeWrites.insertTable(rows, columns, insertLocation, values);
        return target.insertTable(rows, columns, insertLocation, values);
      },
      insertInlinePictureFromBase64: (base64: string, insertLocation: string) => {
        rangeWrites.insertInlinePictureFromBase64(base64, insertLocation);
        requireLocation(insertLocation, ['Before', 'After', 'Start', 'End', 'Replace']);
        return target.insertInlinePictureFromBase64(base64, 'End');
      },
    };
  }
  function makeParagraph(text: string, inheritedStyle = originalStyle): Paragraph {
    const runs: InsertRange[] = [];
    let paragraphStyle = inheritedStyle;
    const paragraph: Paragraph = {
      kind: 'paragraph',
      get text() { return runs.map(run => run.text).join(''); },
      get style() { return paragraphStyle; },
      set style(value: string) { write(`style:${value}`); paragraphStyle = value; },
      runs,
      pictures: [],
      insertText: (value: string, location: string): InsertRange => {
        write(`text:${value}`);
        if (location === 'Replace') runs.length = 0;
        if (value === '\n') {
          const next = paragraph.insertParagraph('', 'After');
          let runStyle: string | undefined;
          // The break belongs to this paragraph; insertion at its end reaches the next.
          return {
            text: value, font: {}, paragraphs: { getFirst: () => paragraph, getLast: () => paragraph },
            get style() { return runStyle; },
            set style(value) { write(`run-style:${value}`); runStyle = value; },
            insertText: next.insertText,
          };
        }
        const previous = runs.at(-1);
        // New text inherits direct formatting already applied at the insertion point.
        const font = { ...previous?.font };
        let runStyle: string | undefined;
        const run: InsertRange = {
          text: value, font: new Proxy(font, {
            set(target, key, value: boolean) {
              write(`font:${String(key)}=${value}`);
              Reflect.set(target, key, value);
              return true;
            },
          }),
          paragraphs: { getFirst: () => paragraph, getLast: () => paragraph },
          insertText: (value, location) => {
            if (location === 'End') run.text += value;
            else expect(location).toBe('After');
            return paragraph.insertText(value, location);
          },
          get style() { return runStyle; },
          set style(value) { write(`run-style:${value}`); runStyle = value; },
        };
        runs.push(run);
        return run;
      },
      getRange: (location) => makeRange(paragraph, location),
      insertParagraph: vi.fn((text: string, location: string) => {
        requireLocation(location, ['Before', 'After']);
        write(`paragraph:${location}`);
        const next = makeParagraph(text, paragraph.style);
        const index = bodyItems.indexOf(paragraph);
        if (index >= 0) bodyItems.splice(index + (location === 'After' ? 1 : 0), 0, next);
        return next;
      }),
      insertTable: vi.fn((_rows: number, _columns: number, location: string, values: string[][]) => {
        requireLocation(location, ['Before', 'After']);
        write(`table:${location}`);
        const table: Table = { kind: 'table', values, style: '' };
        const index = bodyItems.indexOf(paragraph);
        if (index >= 0) bodyItems.splice(index + (location === 'After' ? 1 : 0), 0, table);
        return table;
      }),
      insertInlinePictureFromBase64: vi.fn((base64: string, location: string) => {
        requireLocation(location, ['Replace', 'Start', 'End']);
        write(`picture:${location}`);
        const picture: Picture = { base64 };
        if (location === 'Replace') { paragraph.runs.length = 0; paragraph.pictures.length = 0; }
        if (location === 'Start') paragraph.pictures.unshift(picture); else paragraph.pictures.push(picture);
        return picture;
      }),
    };
    if (text) runs.push({ text, font: {}, paragraphs: { getFirst: () => paragraph, getLast: () => paragraph }, insertText: paragraph.insertText });
    return paragraph;
  }
  const baselineParagraphs = baseline.map(text => makeParagraph(text));
  bodyItems.push(...baselineParagraphs);
  const bodyParagraphs = () => bodyItems.filter((item): item is Paragraph => item.kind === 'paragraph');
  const insertParagraph = vi.fn((text: string, location: string) => {
    requireLocation(location, ['Start', 'End']);
    write(`paragraph:${location}`);
    const paragraph = makeParagraph(text);
    if (location === 'Start') bodyItems.unshift(paragraph); else bodyItems.push(paragraph);
    return paragraph;
  });
  const selectionRange = {
    isEmpty: false,
    text: 'selected words',
    load: vi.fn(),
    paragraphs: { items: baselineParagraphs.slice(0, 1), load: vi.fn() },
    font: new Proxy({}, {
      set: (_target, key) => {
        write(`selection-font:${String(key)}`);
        return true;
      },
    }),
    insertComment: () => {
      write('selection-comment');
      return { id: 'comment-1', load: vi.fn() };
    },
    insertInlinePictureFromBase64: (_base64: string, location: string) => { write(`picture:${location}`); return {}; },
    insertText: (_text: string, location: string) => {
      write(`paragraph:${location}`);
      const paragraph = makeParagraph('');
      if (location === 'Replace') bodyItems.splice(0, 1, paragraph);
      return { text: '', font: {}, paragraphs: { getFirst: () => paragraph, getLast: () => paragraph }, insertText: paragraph.insertText };
    },
  };
  const context = {
    document: {
      body: { insertParagraph, paragraphs: { get items() { return bodyParagraphs(); }, load: vi.fn() } },
      getSelection: () => selectionRange,
    },
    sync: vi.fn(async () => { batches.push(pending); pending = []; }),
  };
  // Formatting-only tests use a view of the same body, excluding baseline items.
  const insertedParagraphs = () => bodyParagraphs().filter(p => !baselineParagraphs.includes(p));
  return { context, batches, bodyItems, bodyParagraphs, baselineParagraphs, insertedParagraphs, selectionRange, rangeWrites, writes };
}

describe('Word paragraph-anchor body behavior', () => {
  function install(context: unknown) {
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
  }

  const textOf = (paragraph: ReturnType<typeof makeWordInsertContext>['baselineParagraphs'][number]) =>
    paragraph.runs.map(run => run.text).join('');

  it.each([
    { label: 'observed last blank paragraph regression', baseline: [''], index: 0 },
    { label: 'middle paragraph order preservation', baseline: ['p0', 'p1', 'p2'], index: 1 },
  ])('inserts mixed-line-break text into the body: $label', async ({ baseline, index }) => {
    const model = makeWordInsertContext('Normal', baseline);
    install(model.context);
    const result = await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
      text: '# Head\r\nBody **bold**\r## Two', location: 'afterParagraph', paragraphIndex: index,
    });
    expect(result).toMatchObject({ success: true, data: { paragraphsInserted: 3, location: 'afterParagraph', paragraphIndex: index } });
    expect(model.bodyParagraphs().map(textOf)).toEqual([
      ...baseline.slice(0, index + 1), 'Head', 'Body bold', 'Two', ...baseline.slice(index + 1),
    ]);
    const inserted = model.bodyParagraphs().slice(index + 1, index + 4);
    expect(inserted.map(p => p.style)).toEqual(['Heading 1', 'Normal', 'Heading 2']);
    expect(inserted[1]!.runs.map(run => [run.text, run.font])).toEqual([
      ['Body ', {}], ['bold', { bold: true }],
    ]);
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
    expect(model.batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it.each([0, 1])('keeps one writing sync after the validation read at paragraph %i', async (index) => {
    const model = makeWordInsertContext('Normal', ['p0', 'p1']);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
      text: '# Head\r\nBody **bold**\r## Two', location: 'afterParagraph', paragraphIndex: index,
    })).toMatchObject({ success: true, data: { paragraphsInserted: 3 } });
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
    expect(model.batches[1]!.length).toBeGreaterThan(0);
  });

  it.each([
    { label: 'last paragraph (inferred point-range model)', baseline: [''], index: 0 },
    { label: 'middle paragraph order preservation', baseline: ['p0', 'p1', 'p2'], index: 1 },
  ])('places a table immediately after the target: $label', async ({ baseline, index }) => {
    const model = makeWordInsertContext('Normal', baseline);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_table'), 'insert_table')({
      headers: ['Name', 'Value'], rows: [['Acme Corp'], ['Total', '2', 'trimmed']],
      style: 'Grid Table 1 Light', location: 'afterParagraph', paragraphIndex: index,
    })).toMatchObject({ success: true, data: { rowCount: 2, columnCount: 2 } });
    expect(model.bodyItems.map(item => item.kind === 'paragraph' ? textOf(item) : item.values)).toEqual([
      ...baseline.slice(0, index + 1), [['Name', 'Value'], ['Acme Corp', ''], ['Total', '2']], ...baseline.slice(index + 1),
    ]);
    expect(model.bodyItems[index + 1]).toMatchObject({ kind: 'table', style: 'Grid Table 1 Light' });
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
    expect(model.batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it.each([
    { label: 'last paragraph (inferred point-range model)', baseline: [''], index: 0 },
    { label: 'middle paragraph intended own-paragraph structure', baseline: ['p0', 'p1', 'p2'], index: 1 },
  ])('inserts an image in its own paragraph without changing following runs: $label', async ({ baseline, index }) => {
    const model = makeWordInsertContext('Normal', baseline);
    const following = model.baselineParagraphs[index + 1];
    if (following) {
      following.runs[0]!.font.bold = true;
      following.runs.push({ ...following.runs[0]!, text: ' tail', font: { italic: true } });
    }
    const originalRuns = model.baselineParagraphs.map(p => p.runs.map(r => ({ text: r.text, font: { ...r.font } })));
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_image'), 'insert_image')({
      source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'afterParagraph', paragraphIndex: index, width: 120, height: 60,
    })).toMatchObject({ success: true, data: { location: 'afterParagraph', paragraphIndex: index } });
    const expectedParagraphs = [...model.baselineParagraphs];
    expectedParagraphs.splice(index + 1, 0, expect.objectContaining({ pictures: [{ base64: 'aGVsbG8=', width: 120, height: 60 }], runs: [] }));
    expect(model.bodyParagraphs()).toEqual(expectedParagraphs);
    expect(model.baselineParagraphs.map(p => p.runs.map(r => ({ text: r.text, font: { ...r.font } })))).toEqual(originalRuns);
    expect(model.baselineParagraphs.every(p => p.pictures.length === 0)).toBe(true);
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
    expect(model.batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it('keeps an end image in the last paragraph with its dimensions', async () => {
    const model = makeWordInsertContext('Normal', ['p0', 'p1', 'p2']);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_image'), 'insert_image')({
      source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'end', width: 80, height: 40,
    })).toMatchObject({ success: true, data: { location: 'end' } });
    expect(model.bodyParagraphs()).toEqual(model.baselineParagraphs);
    expect(model.bodyParagraphs().map(p => ({ text: textOf(p), pictures: p.pictures }))).toEqual([
      { text: 'p0', pictures: [] }, { text: 'p1', pictures: [] },
      { text: 'p2', pictures: [{ base64: 'aGVsbG8=', width: 80, height: 40 }] },
    ]);
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
    expect(model.batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it.each(['insert_text', 'insert_table', 'insert_image'])('rejects invalid indices without any writes in %s', async (action) => {
    for (const paragraphIndex of [-1, 3, 0.5, NaN, Infinity]) {
      const model = makeWordInsertContext('Normal', ['p0', 'p1', 'p2']);
      install(model.context);
      expect(await mustGet(getWordCommandHandler(action), action)({
        text: 'Text', headers: ['Header'], rows: [], source: { type: 'base64', base64: 'aGVsbG8=' },
        location: 'afterParagraph', paragraphIndex,
      })).toMatchObject({ success: false, code: 'INVALID_ARGUMENT', error: expect.stringContaining('Document has 3 paragraphs') });
      expect(model.batches).toEqual([[]]);
      expect(model.bodyParagraphs().map(textOf)).toEqual(['p0', 'p1', 'p2']);
      expect(model.context.document.body.insertParagraph).not.toHaveBeenCalled();
      for (const paragraph of model.baselineParagraphs) {
        expect(paragraph.insertParagraph).not.toHaveBeenCalled();
        expect(paragraph.insertTable).not.toHaveBeenCalled();
        expect(paragraph.insertInlinePictureFromBase64).not.toHaveBeenCalled();
      }
      for (const insert of Object.values(model.rangeWrites)) expect(insert).not.toHaveBeenCalled();
    }
  });
});

describe('one Word insert undo step', () => {
  it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceSelection'])(
    'inserts all lines before styles and marks at %s', async (location) => {
      const { context, batches } = makeWordInsertContext();
      mockOfficeApp('Word', context);
      Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
      expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
        text: '# Intro **bold**\n## Second *italic*', location, paragraphIndex: 0,
      })).toMatchObject({ success: true });
      expect(batches.filter(batch => batch.length)).toHaveLength(1);
      expect(batches.slice(0, -1).every(batch => batch.length === 0)).toBe(true);
      const writes = batches.flat();
      const lastInsert = writes.findLastIndex(event => event.startsWith('text:') || event.startsWith('paragraph:'));
      const firstStyle = writes.findIndex(event => event.startsWith('style:'));
      const lastStyle = writes.findLastIndex(event => event.startsWith('style:'));
      const firstMark = writes.findIndex(event => event.startsWith('font:'));
      expect(firstStyle).toBeGreaterThan(lastInsert);
      expect(firstMark).toBeGreaterThan(lastStyle);
      expect(writes.filter(event => event.startsWith('font:')).sort()).toEqual(['font:bold=true', 'font:italic=true']);
      if (location === 'replaceSelection') expect(writes).toContain('text:\n');
    },
  );

  it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceSelection'])(
    'styles a single paragraph before applying whole-line marks at %s', async (location) => {
      const { context, batches } = makeWordInsertContext();
      mockOfficeApp('Word', context);
      Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
      expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
        text: '***Whole line***', style: 'Quote', location, paragraphIndex: 0,
      })).toMatchObject({ success: true });
      expect(batches.filter(batch => batch.length)).toHaveLength(1);
      expect(batches.flat().filter(event => !event.startsWith('paragraph:')))
        .toEqual(['text:Whole line', 'style:Quote', 'font:bold=true', 'font:italic=true']);
    },
  );

  it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceSelection'])(
    'queues bold and italic runs before one writing sync at %s', async (location) => {
      const { context, batches, insertedParagraphs } = makeWordInsertContext();
      mockOfficeApp('Word', context);
      Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
      const result = await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
        text: '# same **same** *slant*\nSecond **bold**', location, paragraphIndex: 0,
      });
      expect(result.success).toBe(true);
      expect(batches.filter(batch => batch.length > 0)).toHaveLength(1);
      expect(batches.slice(0, -1).every(batch => batch.length === 0)).toBe(true);
      // Paragraph targets and the selection are read once before the one writing sync.
      expect(context.sync).toHaveBeenCalledTimes(['afterParagraph', 'beforeParagraph', 'replaceSelection'].includes(location) ? 2 : 1);
      const paragraphs = insertedParagraphs();
      const first = paragraphs.find(p => p.runs.map(r => r.text).join('') === 'same same slant');
      expect(first).toBeDefined();
      expect(first!.style).toBe('Heading 1');
      expect(first!.runs.map(r => [r.text, r.font.bold, r.font.italic])).toEqual([
        ['same ', undefined, undefined], ['same', true, undefined], [' ', undefined, undefined], ['slant', undefined, true],
      ]);
      expect(paragraphs.flatMap(p => p.runs).every(run => run.style === undefined)).toBe(true);
      expect(paragraphs.map(p => p.runs.map(r => r.text).join(''))).toEqual(['same same slant', 'Second bold']);
    },
  );

  it.each(['# Head\r\nBody', '# Head\rBody', '# Head\r\n\r\nBody'])('splits Windows and Word line breaks in %j', async (text) => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text }))
      .toMatchObject({ success: true, data: { paragraphsInserted: 2 } });
    expect(insertedParagraphs().map(p => ({ text: p.runs.map(r => r.text).join(''), style: p.style })))
      .toEqual([{ text: 'Head', style: 'Heading 1' }, { text: 'Body', style: 'Normal' }]);
    expect(batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceParagraph', 'replaceSelection', 'cursor'].flatMap(
    location => ['\n', '\r\n', '\r', '\n\n\r\n'].map(text => [location, text] as const),
  ))('refuses text of only line breaks at %s (%j) before any sync, so nothing is written or emptied', async (location, text) => {
    const { context, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
    const run = vi.spyOn(g.Word as { run: (fn: (ctx: unknown) => Promise<unknown>) => Promise<unknown> }, 'run');
    const result = await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text, location, paragraphIndex: 0 });
    expect(result).toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
    expect(result.error).toContain('only line breaks');
    expect(run).not.toHaveBeenCalled();
    expect(context.sync).not.toHaveBeenCalled();
    expect(batches.flat()).toEqual([]);
  });

  it.each(['Quote', 'Heading 4'])('leaves plain runs free of direct bold and italic with style %s', async (style) => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: 'Plain text', style }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs()[0]!.style).toBe(style);
    expect(insertedParagraphs()[0]!.runs[0]!.font).toEqual({});
    expect(batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it('inserts every part before applying direct formatting, without assigning false', async () => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '**Bold** plain *italic* plain ***both*** plain' }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs()[0]!.runs.map(run => run.font)).toEqual([
      { bold: true }, {}, { italic: true }, {},
      { bold: true, italic: true }, {},
    ]);
    expect(batches.flat().some(event => event.endsWith('=false'))).toBe(false);
    const writes = batches.flat();
    expect(writes.findIndex(event => event.startsWith('font:')))
      .toBeGreaterThan(writes.findLastIndex(event => event.startsWith('text:')));
  });

  it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceSelection'])(
    'puts the heading style on the paragraph and no run at %s', async (location) => {
      const { context, insertedParagraphs, batches } = makeWordInsertContext();
      mockOfficeApp('Word', context);
      Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
      expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '# Plan for **Q3**', location, paragraphIndex: 0 }))
        .toMatchObject({ success: true });
      expect(insertedParagraphs()[0]!.style).toBe('Heading 1');
      expect(insertedParagraphs()[0]!.runs.map(run => [run.text, run.style, run.font]))
        .toEqual([['Plan for ', undefined, {}], ['Q3', undefined, { bold: true }]]);
      expect(batches.filter(batch => batch.length)).toHaveLength(1);
    },
  );

  it('keeps the Quote baseline after inline emphasis', async () => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '*Emphasis* remainder', style: 'Quote' }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs()[0]!.style).toBe('Quote');
    expect(insertedParagraphs()[0]!.runs.map(run => [run.style, run.font]))
      .toEqual([[undefined, { italic: true }], [undefined, {}]]);
    expect(batches.flat().some(event => event.endsWith('=false'))).toBe(false);
  });

  it('keeps adjacent bold and italic parts independent', async () => {
    const { context, insertedParagraphs } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '**a***b*' }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs()[0]!.runs.map(run => [run.text, run.font]))
      .toEqual([['a', { bold: true }], ['b', { italic: true }]]);
  });

  it('applies a replacement heading to the text after the paragraph break', async () => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After', replace: 'Replace' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: 'Intro\n# Heading', location: 'replaceSelection' }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs().map(p => ({ text: p.runs.map(r => r.text).join(''), style: p.style })))
      .toEqual([{ text: 'Intro', style: 'Normal' }, { text: 'Heading', style: 'Heading 1' }]);
    expect(batches.filter(batch => batch.length)).toHaveLength(1);
  });

  it.each(['Normal', 'Quote'])('keeps the original %s style after a replacement heading', async (originalStyle) => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext(originalStyle);
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After', replace: 'Replace' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '# Title\nBody', location: 'replaceSelection' }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs().map(p => p.style)).toEqual(['Heading 1', originalStyle]);
    expect(batches.filter(batch => batch.length)).toHaveLength(1);
    expect(context.sync).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['5 * 3', '5 * 3'],
    ['a * b ** c', 'a  b * c'],
  ])('finishes inserting text containing an unmatched asterisk: %s', async (text, expected) => {
    const { context, insertedParagraphs, batches } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { end: 'End', after: 'After' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text }))
      .toMatchObject({ success: true });
    expect(insertedParagraphs()[0]!.runs.map(run => run.text).join('')).toBe(expected);
    expect(batches.filter(batch => batch.length)).toHaveLength(1);
  });
});

function makeAddSlideContext() {
  let pending: string[] = [];
  const batches: string[][] = [];
  const events: string[] = [];
  const textRange = { set text(value: string) { pending.push(`text:${value}`); } };
  const slide = {
    id: 'new-slide',
    moveTo: vi.fn(() => { events.push('move'); pending.push('move'); }),
    load: vi.fn(),
    shapes: { items: ['Title', 'Subtitle', 'Content'].map(name => ({ name, textFrame: { textRange } })), load: vi.fn(() => { events.push('shapes.load'); }) },
  };
  const slides = {
    items: [] as typeof slide[], load: vi.fn(),
    add: vi.fn(() => { events.push('add'); pending.push('add'); slides.items.push(slide); }),
    getItemAt: vi.fn((index: number) => { events.push(`get:${index}`); return slide; }),
  };
  const sync = vi.fn(async () => { events.push('sync'); batches.push(pending); pending = []; });
  return { context: { presentation: { slides }, sync }, slides, slide, batches, events };
}

describe('PowerPoint undo values and batching', () => {
  it.each([undefined, 'New title'])('adds and moves in one write, with a second only for text %s', async (title) => {
    const { context, batches, events } = makeAddSlideContext();
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({ position: 1, title }))
      .toMatchObject({ success: true, data: { slideId: 'new-slide', slideNumber: 1 } });
    expect(batches.filter(batch => batch.length)).toEqual(title === undefined ? [['add', 'move']] : [['add', 'move'], ['text:New title']]);
    expect(events.slice(events.indexOf('add'), events.indexOf('add') + 4)).toEqual(['add', 'get:0', 'move', ...(title === undefined ? ['sync'] : ['shapes.load'])]);
  });

  it('rejects an unavailable move API before adding anything', async () => {
    const { context, slide, slides } = makeAddSlideContext();
    Object.assign(slide, { moveTo: undefined });
    // An existing slide proxy exposes the same API as the prospective new slide.
    slides.items.push(slide);
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({ position: 1 }))
      .toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
    expect(slides.add).not.toHaveBeenCalled();
  });

  it('returns previous text before replacing a shape', async () => {
    const { context, shape } = makePowerPointContext();
    Object.assign(shape, { textFrame: { load: vi.fn(), textRange: { text: 'Previous text' } } });
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('update_text'), 'update_text')({ slideIndex: 1, target: { type: 'shapeId', shapeId: shape.id }, text: 'New' }))
      .toMatchObject({ success: true, data: { shapeId: shape.id, previousText: 'Previous text' } });
  });

  it('returns previous notes, including blank notes', async () => {
    const { context, textRange } = makeNotesContext();
    textRange.text = '';
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('set_speaker_notes'), 'set_speaker_notes')({ slideIndex: 1, notes: 'New' }))
      .toMatchObject({ success: true, data: { previousNotes: '' } });
  });

  it('returns only the previous formatting properties that it changed', async () => {
    const { context, shape } = makePowerPointContext();
    Object.assign(shape, { load: vi.fn() });
    Object.assign(shape.fill, { type: 'Solid', foregroundColor: '#112233', load: vi.fn() });
    mockOfficeApp('PowerPoint', context);
    expect(await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({ slideIndex: 1, target: { type: 'shapeId', shapeId: shape.id }, formatting: { fillColor: '#ffffff', name: 'New name', left: 20 } }))
      .toMatchObject({ success: true, data: { previous: { fillColor: '#112233', name: 'Title 1', left: 0 } } });
  });

  it.each([null, ''])('omits absent previous fill and line colors (%s)', async (color) => {
    const { context, shape } = makePowerPointContext();
    Object.assign(shape.fill, { type: 'NoFill', foregroundColor: color });
    Object.assign(shape.lineFormat, { color });
    mockOfficeApp('PowerPoint', context);
    const result = await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({
      slideIndex: 1, target: { type: 'shapeId', shapeId: shape.id },
      formatting: { fillColor: '#ffffff', lineColor: '#ffffff', name: 'New' },
    });
    expect(result).toMatchObject({ success: true, data: { previousFillType: 'NoFill' } });
    if (result.success) expect((result.data as { previous: unknown }).previous).toEqual({ name: 'Title 1' });
  });
});

it('rejects unsupported slide movement requirements before creation', async () => {
  const { context, slides } = makeAddSlideContext();
  mockOfficeApp('PowerPoint', context);
  g.Office = { context: { requirements: { isSetSupported: vi.fn(() => false) } } };
  expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({ position: 1 }))
    .toMatchObject({ success: false, code: 'UNSUPPORTED_OPERATION' });
  expect(slides.add).not.toHaveBeenCalled();
});

it('reports a previous non-solid fill without promising a solid-color inverse', async () => {
  const { context, shape } = makePowerPointContext();
  shape.fill.type = 'Gradient';
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({
    slideIndex: 1, target: { type: 'shapeId', shapeId: shape.id }, formatting: { fillColor: '#ffffff' },
  })).toMatchObject({ success: true, data: { previousFillType: 'Gradient', previous: { fillColor: '#112233' } } });
});

it.each(['end', 'start', 'afterParagraph', 'beforeParagraph', 'replaceSelection'])(
  'preserves an explicit style over markdown headings at %s without an extra write', async (location) => {
    const { context, batches, insertedParagraphs } = makeWordInsertContext();
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: '# **Bold**\n*Italic*', style: 'Quote', location, paragraphIndex: 0 }))
      .toMatchObject({ success: true });
    expect(batches.filter(batch => batch.length > 0)).toHaveLength(1);
    expect(insertedParagraphs().map(p => p.style)).toEqual(['Quote', 'Quote']);
  },
);

it.each(['title', 'subtitle', 'body'])('adds slide %s in a second writing sync', async (placeholder) => {
  const { context, batches } = makeAddSlideContext();
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({ [placeholder]: 'New text' }))
    .toMatchObject({ success: true });
  expect(batches.filter(batch => batch.length)).toEqual([['add'], ['text:New text']]);
});

it('adds an empty slide at the end with one writing sync', async () => {
  const { context, batches } = makeAddSlideContext();
  mockOfficeApp('PowerPoint', context);
  expect(await mustGet(getPowerpointCommandHandler('add_slide'), 'add_slide')({}))
    .toMatchObject({ success: true, data: { slideNumber: 1 } });
  expect(batches.filter(batch => batch.length)).toEqual([['add']]);
});

it('returns no untouched properties in previous shape formatting', async () => {
  const { context, shape } = makePowerPointContext();
  mockOfficeApp('PowerPoint', context);
  const result = await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({
    slideIndex: 1, target: { type: 'shapeId', shapeId: shape.id }, formatting: { name: 'New' },
  });
  expect(result.success).toBe(true);
  if (result.success) expect((result.data as { previous: unknown }).previous).toEqual({ name: 'Title 1' });
});

describe('Word paragraph positions are checkable (FOX-7780 Stage 23)', () => {
  function install(context: unknown) {
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' }, BreakType: { page: 'Page', line: 'Line', sectionNext: 'SectionNext', sectionContinuous: 'SectionContinuous' } });
  }
  const anchorB = { index: 1, number: 2, opening: 'B delivery' };

  it.each([
    ['insert_text', { text: 'New', location: 'afterParagraph' }],
    ['insert_text', { text: 'New', location: 'beforeParagraph' }],
    ['insert_table', { headers: ['H'], rows: [['r']], location: 'afterParagraph' }],
    ['insert_image', { source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'afterParagraph' }],
  ] as const)('%s %o returns the anchor paragraph it used, in the same two batches', async (action, params) => {
    const model = makeWordInsertContext('Normal', ['A intro', 'B delivery', 'C close']);
    install(model.context);
    expect(await mustGet(getWordCommandHandler(action), action)({ ...params, paragraphIndex: 1 }))
      .toMatchObject({ success: true, data: { anchor: anchorB } });
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
  });

  it('cuts a long anchor opening to 80 characters', async () => {
    const model = makeWordInsertContext('Normal', ['x'.repeat(100)]);
    install(model.context);
    const result = await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: 'New', location: 'afterParagraph', paragraphIndex: 0 });
    expect(result).toMatchObject({ success: true, data: { anchor: { index: 0, number: 1, opening: `${'x'.repeat(80)}…` } } });
  });

  it('insert_break and add_comment return the anchor paragraph', async () => {
    const { context, paragraphs } = makeWordParagraphsContext(['A intro', 'B delivery', 'C close']);
    const comment = { id: 'c1', load: vi.fn() };
    for (const paragraph of paragraphs) Object.assign(paragraph, {
      insertBreak: vi.fn(), getRange: () => ({ insertComment: () => comment }),
    });
    install(context);
    expect(await mustGet(getWordCommandHandler('insert_break'), 'insert_break')({ type: 'page', paragraphIndex: 1 }))
      .toMatchObject({ success: true, data: { paragraphIndex: 1, anchor: anchorB } });
    expect(await mustGet(getWordCommandHandler('add_comment'), 'add_comment')({ text: 'Note', target: { type: 'paragraph', paragraphIndex: 1 } }))
      .toMatchObject({ success: true, data: { commentId: 'c1', anchor: anchorB } });
  });

  it('find_text gives the real paragraph index, and none for a repeated paragraph', async () => {
    const texts = ['Intro', 'Delivery is late', 'Close', 'Delivery is late'];
    const unique = ['Intro', 'Close', 'Delivery is on time'];
    for (const [doc, expected] of [[texts, null], [unique, 2]] as const) {
      const match = { text: 'Delivery', paragraphs: { getFirst: () => ({ text: doc.find(t => t.startsWith('Delivery'))!, load: vi.fn() }) } };
      const context = {
        document: { body: { paragraphs: { items: doc.map(text => ({ text })), load: vi.fn() }, search: () => ({ items: [match], load: vi.fn() }) } },
        sync: vi.fn(async () => {}),
      };
      install(context);
      expect(await mustGet(getWordCommandHandler('find_text'), 'find_text')({ searchText: 'Delivery' }))
        .toMatchObject({ success: true, data: { matches: [{ paragraphIndex: expected }] } });
    }
  });

  it('find_text gives no paragraph index before WordApi 1.3, where body paragraphs leave out tables', async () => {
    const match = { text: 'Delivery', paragraphs: { getFirst: () => ({ text: 'Delivery', load: vi.fn() }) } };
    const paragraphs = { items: [{ text: 'Delivery' }], load: vi.fn() };
    install({ document: { body: { paragraphs, search: () => ({ items: [match], load: vi.fn() }) } }, sync: vi.fn(async () => {}) });
    const isSetSupported = vi.fn(() => false);
    g.Office = { context: { requirements: { isSetSupported } } };
    expect(await mustGet(getWordCommandHandler('find_text'), 'find_text')({ searchText: 'Delivery' }))
      .toMatchObject({ success: true, data: { matches: [{ paragraphIndex: null, paragraphText: 'Delivery' }] } });
    expect(isSetSupported).toHaveBeenCalledWith('WordApi', '1.3');
    expect(paragraphs.load).not.toHaveBeenCalled();
  });
});

describe('excel write_range starts at the top-left cell (FOX-7780 Stage 23, F4)', () => {
  it.each(['A6', 'A6:D6'])('writes a 1x4 row given %s to A6:D6', async (range) => {
    const written: Array<{ address: string; values: unknown }> = [];
    const at = (col: number, row: number, cols: number, rows: number) => ({
      getCell: (r: number, c: number) => at(col + c, row + r, 1, 1),
      getResizedRange: (dr: number, dc: number) => {
        const target = { address: `${String.fromCharCode(65 + col)}${row}:${String.fromCharCode(65 + col + cols - 1 + dc)}${row + rows - 1 + dr}` };
        return new Proxy(target, { set: (_t, key, value) => { if (key === 'values') written.push({ address: target.address, values: value }); return true; } });
      },
    });
    const parse = (address: string) => {
      const [start, end = start] = address.split(':');
      const col = start!.charCodeAt(0) - 65, row = Number(start!.slice(1));
      return at(col, row, end!.charCodeAt(0) - 65 - col + 1, Number(end!.slice(1)) - row + 1);
    };
    mockOfficeApp('Excel', { workbook: { worksheets: { getActiveWorksheet: () => ({ getRange: parse }) } }, sync: vi.fn(async () => {}) });
    expect(await mustGet(getExcelCommandHandler('write_range'), 'write_range')({ range, values: [['a', 'b', 'c', 'd']] }))
      .toMatchObject({ success: true });
    expect(written).toEqual([{ address: 'A6:D6', values: [['a', 'b', 'c', 'd']] }]);
  });
});

describe('excel set_formula starts at one cell', () => {
  it.each([
    { cell: 'E2:F10', sheet: 'Sheet1', fillDown: undefined, writtenCell: 'Sheet1!E2' },
    { cell: 'E2:F10', sheet: 'Sheet1', fillDown: 3, writtenCell: 'Sheet1!E2:E5' },
    { cell: "'Quarter 1'!$E$2", sheet: "'Quarter 1'", fillDown: 3, writtenCell: "'Quarter 1'!E2:E5" },
  ])('writes from $cell with fillDown=$fillDown', async ({ cell, sheet, fillDown, writtenCell }) => {
    const fillTarget = { address: `${sheet}!E2:E5`, load: vi.fn() };
    const getAbsoluteResizedRange = vi.fn(() => fillTarget);
    const start = {
      address: `${sheet}!E2`,
      load: vi.fn(),
      formulas: [] as string[][],
      autoFill: vi.fn(),
      getResizedRange: vi.fn(() => ({ getAbsoluteResizedRange })),
    };
    const getCell = vi.fn(() => start);
    const addressedRange = cell.includes(':') ? {
      getCell,
      set formulas(_formulas: string[][]) {
        // Office rejects a 1x1 array assigned to this rectangle.
        throw Object.assign(new Error('Formula dimensions do not match range'), { code: 'InvalidArgument' });
      },
    } : { ...start, getCell };
    const getRange = vi.fn(() => addressedRange);
    const sync = vi.fn(async () => {});
    mockOfficeApp('Excel', {
      workbook: { worksheets: { getActiveWorksheet: () => ({ getRange }) } },
      sync,
    });
    Object.assign(g.Excel as object, { AutoFillType: { fillDefault: 'FillDefault' } });

    const formula = '=D2*2';
    expect(await mustGet(getExcelCommandHandler('set_formula'), 'set_formula')({ cell, formula, fillDown }))
      .toMatchObject({ success: true, data: { cell: writtenCell, formula } });
    expect(getRange).toHaveBeenCalledWith(cell);
    expect(getCell).toHaveBeenCalledWith(0, 0);
    expect(start.formulas).toEqual([[formula]]);
    if (fillDown) {
      expect(start.getResizedRange).toHaveBeenCalledWith(fillDown, 0);
      expect(getAbsoluteResizedRange).toHaveBeenCalledWith(4, 1);
      expect(start.autoFill).toHaveBeenCalledWith(fillTarget, 'FillDefault');
    } else {
      expect(start.autoFill).not.toHaveBeenCalled();
    }
    expect((fillDown ? fillTarget : start).load).toHaveBeenCalledBefore(sync);
    expect((fillDown ? fillTarget : start).load).toHaveBeenCalledWith('address');
    expect(sync).toHaveBeenCalledTimes(1);
  });
});

it('anchors an Excel comment to the top-left cell of a rectangle', async () => {
  const start = { address: 'B5' };
  const getCell = vi.fn(() => start);
  const add = vi.fn(() => ({ id: 'comment-1', load: vi.fn() }));
  const sheet = { getRange: () => ({ getCell }), comments: { add } };
  mockOfficeApp('Excel', {
    workbook: { worksheets: { getActiveWorksheet: () => sheet } },
    sync: vi.fn(async () => {}),
  });

  expect(await mustGet(getExcelCommandHandler('add_comment'), 'add_comment')({ cell: 'B5:C7', text: 'Check total' }))
    .toMatchObject({ success: true, data: { commentId: 'comment-1' } });
  expect(getCell).toHaveBeenCalledWith(0, 0);
  expect(add).toHaveBeenCalledWith(start, 'Check total');
});

// ---------------------------------------------------------------------------
// PowerPoint — slide size on reads, read-back bounds on placing commands
// (FOX-7780 Stage 25: a text box at top 620 on a 540-pt slide was reported as placed)
// ---------------------------------------------------------------------------

/** A PowerPoint context whose host does (or does not) have PowerPointApi 1.10's pageSetup. */
function makeSizedPowerPointContext(hasSlideSize: boolean) {
  const made = makePowerPointContext();
  const pageSetup = { slideWidth: 960, slideHeight: 540, load: vi.fn() };
  Object.assign(made.context.presentation, { pageSetup });
  Object.assign(made.slide, { id: 'slide-1' });
  mockOfficeApp('PowerPoint', made.context);
  Object.assign(g.PowerPoint as object, { GeometricShapeType: { rectangle: 'Rectangle' } });
  const isSetSupported = vi.fn((_set: string, version: string) => version !== '1.10' || hasSlideSize);
  g.Office = { context: { requirements: { isSetSupported } } };
  return { ...made, pageSetup, isSetSupported };
}

describe('powerpoint slide size on reads', () => {
  const reads = ['get_slides', 'get_slide_content', 'get_presentation_properties'];

  it.each(reads)('%s returns the slide size when PowerPoint reports it', async (action) => {
    const { pageSetup, isSetSupported } = makeSizedPowerPointContext(true);
    expect(await mustGet(getPowerpointCommandHandler(action), action)({ slideIndex: 1 }))
      .toMatchObject({ success: true, data: { slideSize: { width: 960, height: 540 } } });
    expect(isSetSupported).toHaveBeenCalledWith('PowerPointApi', '1.10');
    expect(pageSetup.load).toHaveBeenCalledWith('slideWidth,slideHeight');
  });

  it.each(reads)('%s returns slideSize null, without touching pageSetup, on an older PowerPoint', async (action) => {
    const { pageSetup } = makeSizedPowerPointContext(false);
    expect(await mustGet(getPowerpointCommandHandler(action), action)({ slideIndex: 1 }))
      .toMatchObject({ success: true, data: { slideSize: null } });
    expect(pageSetup.load).not.toHaveBeenCalled();
  });
});

describe('powerpoint placed-shape bounds', () => {
  const position = { left: 120, top: 620, width: 720, height: 40 };
  const placing: Array<[string, Record<string, unknown>]> = [
    ['add_text_box', { text: 'Note', position }],
    ['add_shape', { shapeType: 'rectangle', position }],
    ['add_image', { source: { type: 'base64', base64: 'iVBORw0KGgo=' }, position }],
    ['format_shape', { target: { type: 'shapeId', shapeId: 'shape-42' }, formatting: { top: 620 } }],
  ];

  function placeable(hasSlideSize: boolean) {
    const made = makeSizedPowerPointContext(hasSlideSize);
    const { context, slide, shape } = made;
    Object.assign(shape, { left: 120, top: 100, width: 720, height: 40, textFrame: { textRange: { text: '', font: {}, paragraphFormat: {} } } });
    Object.assign(slide.shapes, { addTextBox: () => shape, addGeometricShape: () => shape, addImage: () => shape });
    // PowerPoint grows the box to fit its text when it syncs: the result must carry
    // PowerPoint's own numbers, not echo the request back.
    context.sync.mockImplementation(async () => { if (shape.top === 620) shape.height = 44; });
    return made;
  }

  it.each(placing)('%s returns the bounds PowerPoint reports after the write, and the slide size', async (action, params) => {
    const { shape } = placeable(true);
    if (action !== 'format_shape') Object.assign(shape, { left: 120, top: 620, width: 720, height: 40 });
    expect(await mustGet(getPowerpointCommandHandler(action), action)({ slideIndex: 1, ...params })).toMatchObject({
      success: true,
      data: { shapeId: 'shape-42', slideIndex: 1, bounds: { left: 120, top: 620, width: 720, height: 44 }, slideSize: { width: 960, height: 540 } },
    });
  });

  it.each(placing)('%s returns slideSize null on an older PowerPoint, still with its bounds', async (action, params) => {
    const { shape, pageSetup } = placeable(false);
    if (action !== 'format_shape') Object.assign(shape, { left: 120, top: 620, width: 720, height: 40 });
    expect(await mustGet(getPowerpointCommandHandler(action), action)({ slideIndex: 1, ...params })).toMatchObject({
      success: true, data: { bounds: { left: 120, top: 620, width: 720, height: 44 }, slideSize: null },
    });
    expect(pageSetup.load).not.toHaveBeenCalled();
  });

  it('format_shape reports the whole box when only the height changes', async () => {
    const { shape } = placeable(true);
    Object.assign(shape, { top: 500 });
    expect(await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({
      slideIndex: 1, target: { type: 'shapeId', shapeId: 'shape-42' }, formatting: { height: 100 },
    })).toMatchObject({ success: true, data: { bounds: { left: 120, top: 500, width: 720, height: 100 }, previous: { height: 40 } } });
  });

  it('format_shape commits its writes in the same sync that reads the bounds back', async () => {
    const { context, shape } = placeable(false);
    const trace: string[] = [];
    let top = shape.top as number;
    Object.defineProperty(shape, 'top', { get: () => top, set: (value: number) => { trace.push('write top'); top = value; }, configurable: true });
    const load = shape.load as ReturnType<typeof vi.fn>;
    load.mockImplementation((props: string) => { trace.push(`load ${props}`); });
    const sync = context.sync.getMockImplementation();
    context.sync.mockImplementation(async () => { trace.push('sync'); await sync?.(); });
    await mustGet(getPowerpointCommandHandler('format_shape'), 'format_shape')({
      slideIndex: 1, target: { type: 'shapeId', shapeId: 'shape-42' }, formatting: { top: 620 },
    });
    // No sync sits between the write and the bounds read, so no later sync can fail
    // and turn a move PowerPoint already made into an error.
    expect(trace.slice(trace.indexOf('write top'))).toEqual(['write top', 'load id,left,top,width,height', 'sync']);
  });

  it('keeps a created shape a success when the slide size read fails', async () => {
    const { pageSetup } = placeable(true);
    pageSetup.load.mockImplementation(() => { throw new Error('pageSetup unavailable'); });
    expect(await mustGet(getPowerpointCommandHandler('add_text_box'), 'add_text_box')({ slideIndex: 1, text: 'Note', position }))
      .toMatchObject({ success: true, data: { shapeId: 'shape-42', slideSize: null } });
  });
});

describe('a Word edit lands only where it was aimed (FOX-7780 Stage 8 Windows FAIL)', () => {
  function install(context: unknown) {
    mockOfficeApp('Word', context);
    Object.assign(g.Word as object, { InsertLocation: { start: 'Start', end: 'End', after: 'After', before: 'Before', replace: 'Replace' } });
  }
  const textOf = (paragraph: ReturnType<typeof makeWordInsertContext>['baselineParagraphs'][number]) =>
    paragraph.runs.map(run => run.text).join('');
  const offsite = ['Offsite plan', 'Book the venue.', 'Set the budget this week.', 'Send the invites.'];

  const selectionWrites = [
    ['insert_text', { text: '2. Set the **budget** this week.', location: 'replaceSelection' }],
    ['insert_image', { source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'replaceSelection' }],
    ['format_text', { target: { type: 'selection' }, formatting: { bold: true } }],
    ['add_comment', { target: { type: 'selection' }, text: 'Comment' }],
    ['apply_style', { target: { type: 'selection' }, style: 'Quote' }],
  ] as const;
  const wordToolPrefix = 'rebel_office_word_';
  const collectSelectionTargets = (schema: unknown, path: string): string[] => {
    const advertised: string[] = [];
    const visit = (value: unknown, currentPath: string): void => {
      if (value === null || typeof value !== 'object') return;
      for (const [key, nested] of Object.entries(value)) {
        if (key === 'enum' && Array.isArray(nested)) {
          for (const option of nested) {
            if (option === 'replaceSelection' || option === 'selection') advertised.push(`${currentPath}=${option}`);
          }
        } else if (key === 'const' && (nested === 'replaceSelection' || nested === 'selection')) {
          advertised.push(`${currentPath}=${nested}`);
        } else {
          visit(nested, `${currentPath}.${key}`);
        }
      }
    };
    visit(schema, path);
    return advertised;
  };
  const uncoveredSelectionTargets = (advertised: string[], covered: string[]): string[] =>
    advertised.filter(target => !covered.includes(target));

  it('covers every selection target in advertised Word write schemas', () => {
    const advertised: string[] = [];
    for (const [name, tool] of serverHooks.registeredTools) {
      if (!name.startsWith(wordToolPrefix) || !tool.enabled || tool.annotations?.readOnlyHint !== false) continue;
      advertised.push(...collectSelectionTargets(tool.inputSchema, name));
    }
    const covered = selectionWrites.map(([action, params]) =>
      'location' in params
        ? `${wordToolPrefix}${action}.properties.location=${params.location}`
        : `${wordToolPrefix}${action}.properties.target.properties.type=${params.target.type}`);
    expect(uncoveredSelectionTargets(advertised, covered)).toEqual([]);
    expect(covered.sort()).toEqual(advertised.sort());
  });

  it('reports uncovered selection targets advertised by const and enum', () => {
    const advertised = collectSelectionTargets({
      properties: {
        coveredTarget: { properties: { type: { enum: ['selection'] } } },
        constTarget: { anyOf: [{ properties: { type: { const: 'selection' } } }] },
      },
    }, 'rebel_office_word_test');
    const covered = ['rebel_office_word_test.properties.coveredTarget.properties.type=selection'];

    expect(uncoveredSelectionTargets(advertised, covered)).toEqual([
      'rebel_office_word_test.properties.constTarget.anyOf.0.properties.type=selection',
    ]);
  });

  const validator = new AjvJsonSchemaValidator();
  it.each(selectionWrites)('%s refuses an empty selection and writes nothing', async (action, params) => {
    const schema = serverHooks.registeredTools.get(`${wordToolPrefix}${action}`).inputSchema;
    expect(validator.getValidator(schema)(params)).toMatchObject({ valid: true });
    // Seen on Windows: the cursor sat at the start of the heading, and the "replacement" was typed into it.
    const model = makeWordInsertContext('Normal', offsite);
    model.selectionRange.isEmpty = true;
    model.selectionRange.text = '';
    install(model.context);
    const result = await mustGet(getWordCommandHandler(action), action)(params);
    expect(result).toMatchObject({ success: false, code: 'NO_SELECTION' });
    if ('location' in params) {
      expect(result).toMatchObject({ error: expect.stringContaining('Nothing is selected') });
    }
    expect(model.context.sync).toHaveBeenCalledTimes(1);
    expect(model.writes).toEqual([]);
    expect(model.bodyParagraphs().map(textOf)).toEqual(offsite);
  });

  it.each([
    ['insert_text', { text: 'Hello' }, 'paragraph:End'],
    ['insert_image', { source: { type: 'base64', base64: 'aGVsbG8=' } }, 'picture:End'],
  ] as const)('%s with location "cursor" still writes at the person\'s own cursor', async (action, params, written) => {
    const model = makeWordInsertContext('Normal', offsite);
    model.selectionRange.isEmpty = true;
    install(model.context);
    expect(await mustGet(getWordCommandHandler(action), action)({ ...params, location: 'cursor' }))
      .toMatchObject({ success: true });
    expect(model.batches.flat()).toContain(written);
  });

  it.each([
    ['insert_text', { text: 'Hello' }, 'paragraph:End'],
    ['insert_image', { source: { type: 'base64', base64: 'aGVsbG8=' } }, 'picture:End'],
  ] as const)('%s with location "cursor" keeps text the person has selected and writes after it', async (action, params, written) => {
    // Typing at the cursor is not permission to delete what is selected (adversarial security review of 0.4.7).
    const model = makeWordInsertContext('Normal', offsite);
    install(model.context);
    expect(await mustGet(getWordCommandHandler(action), action)({ ...params, location: 'cursor' }))
      .toMatchObject({ success: true });
    expect(model.batches.flat()).toContain(written);
    expect(model.batches.flat().filter(w => w.endsWith(':Replace'))).toEqual([]);
    expect(model.bodyParagraphs().map(textOf)).toEqual(offsite);
  });

  it('the image refusal names locations insert_image has', async () => {
    const model = makeWordInsertContext('Normal', offsite);
    model.selectionRange.isEmpty = true;
    install(model.context);
    const result = await mustGet(getWordCommandHandler('insert_image'), 'insert_image')({
      source: { type: 'base64', base64: 'aGVsbG8=' }, location: 'replaceSelection',
    });
    expect(result).toMatchObject({ code: 'NO_SELECTION' });
    expect(JSON.stringify(result)).not.toContain('replaceParagraph');
  });

  it.each([
    ['', false],
    ['selected words', true],
  ])('before WordApi 1.3, a selection with text %j is %s taken as a selection', async (text, accepted) => {
    const isSetSupported = vi.fn(() => false);
    const model = makeWordInsertContext('Normal', offsite);
    model.selectionRange.text = text;
    install(model.context);
    g.Office = { context: { requirements: { isSetSupported } } };
    const result = await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: 'Hello', location: 'replaceSelection' });
    expect(isSetSupported).toHaveBeenCalledWith('WordApi', '1.3');
    expect(result).toMatchObject(accepted ? { success: true } : { success: false, code: 'NO_SELECTION' });
  });

  it('replaceParagraph changes one list item in place, with only the marked word bold', async () => {
    const model = makeWordInsertContext('Normal', offsite);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
      text: 'Set the **budget** this week.', location: 'replaceParagraph', paragraphIndex: 2,
    })).toMatchObject({ success: true, data: { anchor: { index: 2, number: 3, opening: 'Set the budget this week.' } } });
    expect(model.bodyParagraphs()).toEqual(model.baselineParagraphs);
    expect(model.bodyParagraphs().map(textOf)).toEqual(offsite);
    expect(model.baselineParagraphs[2]!.runs.map(run => [run.text, run.font]))
      .toEqual([['Set the ', {}], ['budget', { bold: true }], [' this week.', {}]]);
    expect(model.baselineParagraphs.map(p => p.style)).toEqual(['Normal', 'Normal', 'Normal', 'Normal']);
    expect(model.batches).toHaveLength(2);
    expect(model.batches[0]).toEqual([]);
  });

  it('replaceParagraph puts further lines in new paragraphs after the replaced one', async () => {
    const model = makeWordInsertContext('Normal', offsite);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({
      text: 'Set the budget.\nAgree the menu.', location: 'replaceParagraph', paragraphIndex: 2,
    })).toMatchObject({ success: true, data: { paragraphsInserted: 2 } });
    expect(model.bodyParagraphs().map(textOf))
      .toEqual(['Offsite plan', 'Book the venue.', 'Set the budget.', 'Agree the menu.', 'Send the invites.']);
  });

  it('replaceParagraph needs a paragraph index, and writes nothing without one', async () => {
    const model = makeWordInsertContext('Normal', offsite);
    install(model.context);
    expect(await mustGet(getWordCommandHandler('insert_text'), 'insert_text')({ text: 'New', location: 'replaceParagraph' }))
      .toMatchObject({ success: false, code: 'INVALID_ARGUMENT' });
    expect(model.bodyParagraphs().map(textOf)).toEqual(offsite);
  });
});

// ---------------------------------------------------------------------------
// Word — read_document says when formatting is mixed (FOX-7780 Stage 27)
// ---------------------------------------------------------------------------

type FakeFont = { name: string | null; size: number | null; bold: boolean | null; italic: boolean | null; color: string | null };

function makeWordFormattingContext(paragraphs: Array<{ text: string; font: FakeFont; words?: Array<{ text: string; bold: boolean | null; italic: boolean | null }> }>) {
  const getTextRanges = vi.fn();
  const wordsLoad = vi.fn();
  const items = paragraphs.map((p) => ({
    text: p.text,
    style: 'List Paragraph',
    font: p.font,
    getTextRanges: (delims: string[], trim: boolean) => {
      getTextRanges(delims, trim);
      return { items: (p.words ?? []).map((w) => ({ text: w.text, font: { bold: w.bold, italic: w.italic } })), load: wordsLoad };
    },
  }));
  const context = {
    document: { body: { paragraphs: { items, load: vi.fn() } } },
    sync: vi.fn(async () => {}),
  };
  return { context, getTextRanges, wordsLoad };
}

const plainFont: FakeFont = { name: 'Aptos', size: 12, bold: false, italic: false, color: '#000000' };

describe('Word read-back says when formatting is mixed (FOX-7780 Stage 27)', () => {
  const read = () => mustGet(getWordCommandHandler('read_document'), 'read_document');

  it('a paragraph with one bold word reads bold "mixed" and names the bold word', async () => {
    const { context } = makeWordFormattingContext([{
      text: 'Set the budget this week.',
      font: { ...plainFont, bold: null },
      words: [
        { text: 'Set', bold: false, italic: false },
        { text: 'the', bold: false, italic: false },
        { text: 'budget', bold: true, italic: false },
        { text: 'this', bold: false, italic: false },
        { text: 'week.', bold: false, italic: false },
      ],
    }]);
    mockOfficeApp('Word', context);
    const result = await read()({ includeFormatting: true });
    expect(result.success).toBe(true);
    const p = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs[0]!;
    expect(p.formatting['bold']).toBe('mixed');
    expect(p.formatting['boldText']).toEqual(['budget']);
    expect(p.formatting['italic']).toBe(false);
    expect(p.formatting).not.toHaveProperty('italicText');
  });

  it('joins adjacent bold or italic words into one stretch', async () => {
    const { context } = makeWordFormattingContext([{
      text: 'A very big budget now',
      font: { ...plainFont, bold: null, italic: null },
      words: [
        { text: 'A', bold: false, italic: true },
        { text: 'very', bold: true, italic: false },
        { text: 'big', bold: true, italic: false },
        { text: 'budget', bold: false, italic: false },
        { text: 'now', bold: true, italic: true },
      ],
    }]);
    mockOfficeApp('Word', context);
    const result = await read()({ includeFormatting: true });
    const f = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs[0]!.formatting;
    expect(f['boldText']).toEqual(['very big', 'now']);
    expect(f['italicText']).toEqual(['A', 'now']);
  });

  it('reports any other property Word cannot give one value for as "mixed"', async () => {
    const { context } = makeWordFormattingContext([{ text: 'Two fonts', font: { name: null, size: null, bold: false, italic: false, color: null } }]);
    mockOfficeApp('Word', context);
    const result = await read()({ includeFormatting: true });
    const f = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs[0]!.formatting;
    expect(f).toMatchObject({ fontName: 'mixed', fontSize: 'mixed', color: 'mixed', bold: false, italic: false });
  });

  it('reads no words for a paragraph whose bold and italic are uniform', async () => {
    const { context, getTextRanges } = makeWordFormattingContext([{ text: 'Plain', font: plainFont }]);
    mockOfficeApp('Word', context);
    await read()({ includeFormatting: true });
    expect(getTextRanges).not.toHaveBeenCalled();
    expect(context.sync).toHaveBeenCalledTimes(1);
  });

  it('keeps a partly bold word out of boldText and lists it apart, so a half-applied bold is not confirmed', async () => {
    const { context } = makeWordFormattingContext([{
      text: 'Set the budget now',
      font: { ...plainFont, bold: null },
      words: [
        { text: 'Set', bold: false, italic: false },
        { text: 'budget', bold: null, italic: false },
        { text: 'now', bold: true, italic: false },
      ],
    }]);
    mockOfficeApp('Word', context);
    const result = await read()({ includeFormatting: true });
    const f = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs[0]!.formatting;
    expect(f['boldText']).toEqual(['now']);
    expect(f['partlyBoldText']).toEqual(['budget']);
  });

  it('reads the words of several mixed paragraphs in one extra sync, loading text and emphasis', async () => {
    const mixed = { text: 'x', font: { ...plainFont, bold: null }, words: [{ text: 'x', bold: true, italic: false }] };
    const { context, wordsLoad } = makeWordFormattingContext([mixed, { text: 'Plain', font: plainFont }, mixed]);
    mockOfficeApp('Word', context);
    await read()({ includeFormatting: true });
    expect(context.sync).toHaveBeenCalledTimes(2);
    expect(wordsLoad).toHaveBeenCalledTimes(2);
    expect(wordsLoad).toHaveBeenCalledWith('text,font/bold,font/italic');
  });

  it('says "unavailable" and reads no words where Word lacks WordApi 1.3', async () => {
    const { context, getTextRanges } = makeWordFormattingContext([{ text: 'x', font: { ...plainFont, italic: null } }]);
    mockOfficeApp('Word', context);
    g.Office = { context: { requirements: { isSetSupported: vi.fn(() => false) } } };
    const result = await read()({ includeFormatting: true });
    const f = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs[0]!.formatting;
    expect(f).toMatchObject({ italic: 'mixed', wordDetail: 'unavailable' });
    expect(f).not.toHaveProperty('italicText');
    expect(getTextRanges).not.toHaveBeenCalled();
  });

  it('reads words for at most 50 mixed paragraphs and marks the rest "skipped"', async () => {
    const mixed = { text: 'x', font: { ...plainFont, bold: null }, words: [{ text: 'x', bold: true, italic: false }] };
    const { context, getTextRanges } = makeWordFormattingContext(Array.from({ length: 51 }, () => mixed));
    mockOfficeApp('Word', context);
    const result = await read()({ includeFormatting: true });
    const ps = (result as { data: { paragraphs: Array<{ formatting: Record<string, unknown> }> } }).data.paragraphs;
    expect(getTextRanges).toHaveBeenCalledTimes(50);
    expect(ps[49]!.formatting['boldText']).toEqual(['x']);
    expect(ps[50]!.formatting).toMatchObject({ bold: 'mixed', wordDetail: 'skipped' });
  });
});
