import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  batchRequests,
  InvalidArgumentsError,
  MAX_ARGUMENT_PROBLEMS,
  tooManyProblemsMessage,
  validateInput,
} from '../src/tools/input-schemas.js';
import { sendEmailMessage, sendEmailSchema } from '../src/tools/gmail-input.js';
import { registerSheets } from '../src/tools/register/sheets.js';
import type { RegisterTool } from '../src/tools/register/registration.js';
import { FILE_READ_CAPABILITIES, fileReadContext } from '../src/file-read-context.js';

const sheetsSchemas = new Map<string, z.ZodTypeAny>();
registerSheets(((name: string, schema: z.ZodTypeAny) => { sheetsSchemas.set(name, schema); }) as unknown as RegisterTool);
const writeValues = sheetsSchemas.get('update_workspace_spreadsheet_values')!;
const batchWrite = sheetsSchemas.get('batch_update_workspace_spreadsheet_values')!;

const email = { email: 'a@example.com', to: ['b@example.com'], subject: 's', body: 'b' };

describe('validateInput problem limit', () => {
  it('stops checking a long list of bad items once it passes the limit', () => {
    const args = { ...email, attachments: new Array(2_000_000).fill(1) };
    const started = Date.now();
    expect(() => validateInput(sendEmailSchema, sendEmailMessage, args)).toThrow(InvalidArgumentsError);
    expect(() => validateInput(sendEmailSchema, sendEmailMessage, args)).toThrow(tooManyProblemsMessage);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('keeps the tool\'s own message when the problems stay under the limit', () => {
    const args = { ...email, attachments: new Array(Math.floor(MAX_ARGUMENT_PROBLEMS / 3) - 1).fill(1) };
    expect(() => validateInput(sendEmailSchema, sendEmailMessage, args)).toThrow(sendEmailMessage);
  });

  it('does not count Sheets cells, so large writes 0.5.14 accepted still pass', () => {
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

  it('bounds the check of the host\'s file-read list the same way', () => {
    const extra = { _meta: { 'files/readMode': { version: 1, mode: 'central', reads: new Array(2_000_000).fill({}) } } };
    const started = Date.now();
    expect(() => fileReadContext(FILE_READ_CAPABILITIES, extra)).toThrow('Negotiated file reads require valid request files/readMode metadata.');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('leaves the problems Zod reports unchanged under the limit', () => {
    const schema = z.object({ a: z.string(), b: z.array(z.number()).min(2) });
    const bad = { a: 1, b: ['x'] };
    let seen: z.ZodIssue[] = [];
    expect(() => validateInput(schema, (issues) => { seen = issues; return 'bad'; }, bad)).toThrow('bad');
    expect(seen).toEqual(schema.safeParse(bad).error!.issues);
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
