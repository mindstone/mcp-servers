import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  batchRequests,
  InvalidArgumentsError,
  validateInput,
} from '../src/tools/input-schemas.js';
import { sendEmailMessage, sendEmailSchema } from '../src/tools/gmail-input.js';
import { registerSheets } from '../src/tools/register/sheets.js';
import { registerDrive } from '../src/tools/register/drive.js';
import { registerCalendar } from '../src/tools/register/calendar.js';
import type { RegisterTool } from '../src/tools/register/registration.js';
import type { ValidationMessage } from '../src/tools/input-schemas.js';
import { FILE_READ_CAPABILITIES, fileReadContext } from '../src/file-read-context.js';

// Counts the host's path checks, so the file-read test can see where checking stopped.
const { pathChecks } = vi.hoisted(() => ({ pathChecks: { count: 0 } }));
vi.mock('node:path', async importOriginal => {
  const actual = await importOriginal<typeof import('node:path')>();
  const isAbsolute = (path: string) => { pathChecks.count += 1; return actual.isAbsolute(path); };
  return { ...actual, isAbsolute, default: { ...actual, isAbsolute } };
});

const registered = new Map<string, { schema: z.ZodTypeAny; message: ValidationMessage }>();
const register = ((name: string, schema: z.ZodTypeAny, message: ValidationMessage) => {
  registered.set(name, { schema, message });
}) as unknown as RegisterTool;
registerSheets(register);
registerDrive(register);
registerCalendar(register);
const writeValues = registered.get('update_workspace_spreadsheet_values')!.schema;
const batchWrite = registered.get('batch_update_workspace_spreadsheet_values')!.schema;

/** Runs the registered check for a tool and returns its refusal message, or undefined if accepted. */
function refusal(tool: string, args: unknown): string | undefined {
  const { schema, message } = registered.get(tool)!;
  try {
    validateInput(schema, message, args);
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidArgumentsError);
    return (error as Error).message;
  }
}

/** Fails the test if a refusal parses the arguments again or reads a problem list. */
function forbidProblemLists(schema: z.ZodTypeAny) {
  return ['safeParse', 'parse', 'safeParseAsync', 'parseAsync', 'safeDecode', 'decode'].map(method =>
    vi.spyOn(schema as unknown as Record<string, () => never>, method).mockImplementation(() => {
      throw new Error(`a refusal must not call ${method}`);
    }));
}

const email = { email: 'a@example.com', to: ['b@example.com'], subject: 's', body: 'b' };
const nullOptions = "Cannot read properties of null (reading 'folderId')";
const driveGeneric = 'Invalid file list parameters. Required: email';
const rsvpAction = 'Invalid invitation response - action must be one of: accept, decline, tentative, propose_new_time. To edit an event, use manage_workspace_calendar_event.';
const rsvpBase = 'Invalid email parameter - must be a string or undefined';
const sheetsGeneric = 'Invalid read spreadsheet values parameters. Required: spreadsheet_id, range; email is optional.';
const sheetsLimits = (fields: string) => `Invalid read spreadsheet values parameters: ${fields} must be positive whole numbers.`;

afterEach(() => { vi.restoreAllMocks(); });

describe('validateInput refuses without listing problems', () => {
  it('refuses one bad item next to a good one with the tool\'s message, never parsing or listing problems', () => {
    const spies = forbidProblemLists(sendEmailSchema);
    const args = { ...email, attachments: [{ name: 'a.txt', content: 'aGk=' }, 1] };
    expect(() => validateInput(sendEmailSchema, sendEmailMessage, args)).toThrow(InvalidArgumentsError);
    expect(() => validateInput(sendEmailSchema, sendEmailMessage, args)).toThrow(sendEmailMessage);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('stops at the first bad item of a list', () => {
    const seen: unknown[] = [];
    const schema = z.object({ items: z.array(z.preprocess(value => { seen.push(value); return value; }, z.string())) });
    expect(() => validateInput(schema, 'bad', { items: [1, 'ok', 2] })).toThrow('bad');
    expect(seen).toEqual([1]);
  });

  it('hands a message builder the arguments, never a problem list', () => {
    const builder = vi.fn((_args: unknown) => 'built');
    const args = { a: 1 };
    expect(() => validateInput(z.object({ a: z.string() }), builder, args)).toThrow('built');
    expect(builder).toHaveBeenCalledExactlyOnceWith(args);
  });
});

describe('tailored refusal messages read only their own fields', () => {
  it.each([
    ['list_drive_files', { email: 'a@example.com', options: null }, nullOptions],
    ['list_drive_files', { options: null }, nullOptions],
    ['list_drive_files', { email: 1, options: null }, driveGeneric],
    ['list_drive_files', { email: 1 }, driveGeneric],
    ['list_drive_files', { email: 'a@example.com', options: { pageSize: 'x' } }, driveGeneric],
    ['list_drive_files', [], driveGeneric],
    ['respond_to_workspace_calendar_event', { email: 'a@example.com' }, rsvpAction],
    ['respond_to_workspace_calendar_event', { email: 1, action: 'update_time' }, rsvpAction],
    ['respond_to_workspace_calendar_event', { email: 1, action: 'accept' }, rsvpBase],
    ['respond_to_workspace_calendar_event', null, rsvpBase],
    ['read_workspace_spreadsheet_values', { spreadsheet_id: 'id', range: 'A1', max_cols: 0, max_rows: 2.5 }, sheetsLimits('max_rows, max_cols')],
    ['read_workspace_spreadsheet_values', { range: 'A1', maxCols: '2' }, sheetsLimits('max_cols')],
    ['read_workspace_spreadsheet_values', { spreadsheet_id: 'id', range: 'A1', max_rows: 2, maxRows: 0 }, 'accepted'],
    ['read_workspace_spreadsheet_values', { spreadsheet_id: 'id', range: 'A1', max_rows: null, maxRows: 0 }, sheetsLimits('max_rows')],
    ['read_workspace_spreadsheet_values', { range: 'A1', max_rows: 3 }, sheetsGeneric],
    ['read_workspace_spreadsheet_values', 'A1', sheetsGeneric],
  ] as const)('%s %j', (tool, args, expected) => {
    const spies = forbidProblemLists(registered.get(tool)!.schema);
    expect(refusal(tool, args) ?? 'accepted').toBe(expected);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('accepts valid calls to those tools', () => {
    expect(refusal('list_drive_files', { email: 'a@example.com', options: { folderId: 'f' } })).toBeUndefined();
    expect(refusal('respond_to_workspace_calendar_event', { email: 'a@example.com', action: 'accept' })).toBeUndefined();
    expect(refusal('read_workspace_spreadsheet_values', { spreadsheet_id: 'id', range: 'A1', maxRows: 2, max_cols: 3 })).toBeUndefined();
  });
});

describe('Sheets writes', () => {
  it('does not check Sheets cells one by one, so large writes 0.5.14 accepted still pass', () => {
    const row = (n: number) => Array.from({ length: n }, (_, i) => i);
    const wide = { email: 'a@example.com', spreadsheet_id: 'id', range: 'A1', values: Array.from({ length: 5_000 }, () => row(20)) };
    expect(() => validateInput(writeValues, 'bad', wide)).not.toThrow();
    const tall = { email: 'a@example.com', spreadsheet_id: 'id', range: 'A1', values: Array.from({ length: 200_000 }, () => row(1)) };
    expect(() => validateInput(writeValues, 'bad', tall)).not.toThrow();
  });

  it('still refuses a Sheets write whose rows are not lists, as 0.5.14 did', () => {
    const args = { email: 'a@example.com', spreadsheet_id: 'id', range: 'A1', values: [[1], 2] };
    expect(() => validateInput(writeValues, 'bad', args)).toThrow('bad');
    expect(() => validateInput(writeValues, 'bad', { ...args, values: 'A1' })).toThrow('bad');
  });

  it('accepts a large batch of small ranges and refuses a malformed entry, as 0.5.14 did', () => {
    const data = Array.from({ length: 40_000 }, (_, i) => ({ range: `A${i * 2 + 1}:B${i * 2 + 1}`, values: [[1, 2]] }));
    const args = { email: 'a@example.com', spreadsheet_id: 'id', data };
    expect(() => validateInput(batchWrite, 'bad', args)).not.toThrow();
    for (const entry of [{ values: [[1]] }, { range: 'A1', values: [1] }, { range: 'A1' }, null, 'A1']) {
      expect(() => validateInput(batchWrite, 'bad', { ...args, data: [entry] })).toThrow('bad');
    }
    expect(() => validateInput(batchWrite, 'bad', { ...args, data: 'A1' })).toThrow('bad');
  });
});

describe('the host\'s file-read list', () => {
  const read = (canonicalPath: string, location: (string | number)[] = ['path']) => ({ location, rawPath: 'a.txt', canonicalPath });
  const central = (reads: unknown[]) => ({ _meta: { 'files/readMode': { version: 1, mode: 'central', reads } } });
  const refused = 'Negotiated file reads require valid request files/readMode metadata.';

  it('returns the parsed reads when every read is valid', () => {
    const valid = read('/data/a.txt', ['attachments', 0, 'path']);
    expect(fileReadContext(FILE_READ_CAPABILITIES, central([valid]))).toEqual({ version: 1, mode: 'central', reads: [valid] });
  });

  it('stops at the first read whose path is not absolute', () => {
    pathChecks.count = 0;
    expect(() => fileReadContext(FILE_READ_CAPABILITIES, central([read('relative.txt'), read('also-relative.txt'), read('/data/a.txt')])))
      .toThrow(refused);
    expect(pathChecks.count).toBe(1);
  });

  it.each([
    ['a negative index', read('/data/x.txt', [-1])],
    ['an unsafe index', read('/data/x.txt', [Number.MAX_SAFE_INTEGER + 1])],
    ['an unknown key', { ...read('/data/x.txt'), extra: true }],
  ])('stops at a first read with %s, before any later path is checked', (_name, first) => {
    pathChecks.count = 0;
    expect(() => fileReadContext(FILE_READ_CAPABILITIES, central([first, read('/data/a.txt'), read('/data/b.txt')])))
      .toThrow(refused);
    expect(pathChecks.count).toBe(0);
  });

  it('refuses one bad location next to a valid read, as before', () => {
    expect(() => fileReadContext(FILE_READ_CAPABILITIES, central([read('/data/a.txt'), read('/data/b.txt', [-1])]))).toThrow(refused);
    expect(() => fileReadContext(FILE_READ_CAPABILITIES, central([read('/data/a.txt'), read('/data/b.txt', [0.5])]))).toThrow(refused);
  });
});

describe('a Docs or Slides batch', () => {
  it('accepts a large batch and refuses one that is empty or holds anything but objects, as 0.5.14 did', () => {
    expect(batchRequests.safeParse(Array.from({ length: 40_000 }, () => ({ insertText: { text: 'a' } }))).success).toBe(true);
    expect(batchRequests.safeParse([[1]]).success).toBe(true);
    for (const bad of [[], [null], ['insertText'], [1], 'requests', {}]) {
      expect(batchRequests.safeParse(bad).success).toBe(false);
    }
  });
});
