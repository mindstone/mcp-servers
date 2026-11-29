import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_WRITE_CAPABILITIES, centralWritePath, fileReadWriteCapabilities, fileWriteContext, isAuthorisedWriteParent, writeModeSchema } from '../src/file-write-context.js';

const write = { location: ['file'], rawPath: '../approved/out', canonicalPath: '/approved/out', target: 'file' as const };
const mode = { version: 1 as const, mode: 'central' as const, writes: [write] };
const extra = (value: unknown) => ({ _meta: { 'files/writeMode': value } });

describe('file write wire v1', () => {
  it('merges read and write negotiation with connector capabilities', () => {
    const reads = { experimental: { 'files/readModes': { version: 1 } } };
    expect(fileReadWriteCapabilities(reads, { keepAlive: {} })).toEqual({ experimental: {
      'files/readModes': { version: 1 }, 'files/writeModes': { version: 1 }, keepAlive: {},
    } });
    expect(reads).toEqual({ experimental: { 'files/readModes': { version: 1 } } });
  });

  it('refuses missing or redirected authorised parents', () => {
    const folder = mkdtempSync(join(tmpdir(), 'write-parent-'));
    try {
      // tmpdir itself can be a symlink on some platforms.
      expect(isAuthorisedWriteParent(realpathSync(folder))).toBe(true);
      expect(isAuthorisedWriteParent(join(folder, 'missing'))).toBe(false);
      symlinkSync(folder, join(folder, 'alias'), 'junction');
      expect(isAuthorisedWriteParent(join(folder, 'alias'))).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('uses exactly the canonical path bound to the operand and target', () => {
    const context = fileWriteContext(FILE_WRITE_CAPABILITIES, extra(mode));
    expect(centralWritePath(context, write.rawPath, ['file'])).toBe(write.canonicalPath);
    for (const [raw, location, target] of [
      ['other', ['file'], 'file'], [write.rawPath, ['other'], 'file'], [write.rawPath, ['file'], 'parent'],
    ] as const) expect(() => centralWritePath(context, raw, [...location], target)).toThrow(/concrete operand/);
    expect(() => centralWritePath({ ...mode, writes: [write, write] }, write.rawPath, ['file'])).toThrow(/concrete operand/);
    const parent = { ...write, canonicalPath: '/approved', target: 'parent' as const };
    expect(centralWritePath({ ...mode, writes: [parent] }, write.rawPath, ['file'], 'parent')).toBe('/approved');
  });

  it('fails closed for missing, malformed, foreign and empty negotiated authority', () => {
    for (const invalid of [undefined, {}, { ...mode, extra: true }, { version: 2, mode: 'standalone' },
      { ...mode, writes: [{ ...write, canonicalPath: 'relative' }] }, { ...mode, writes: [{ ...write, unexpected: true }] }]) {
      expect(() => fileWriteContext(FILE_WRITE_CAPABILITIES, extra(invalid))).toThrow(/request files\/writeMode/);
    }
    expect(() => fileWriteContext(FILE_WRITE_CAPABILITIES, { arguments: extra(mode) })).toThrow();
    expect(() => centralWritePath({ ...mode, writes: [] }, write.rawPath, ['file'])).toThrow(/concrete operand/);
  });

  it('keeps unnegotiated and explicit standalone calls standalone', () => {
    for (const capabilities of [undefined, {}, { experimental: { 'files/writeModes': { version: 2 } } }]) {
      expect(fileWriteContext(capabilities, extra(mode))).toEqual({ version: 1, mode: 'standalone' });
    }
    const standalone = writeModeSchema.parse({ version: 1, mode: 'standalone' });
    expect(fileWriteContext(FILE_WRITE_CAPABILITIES, extra(standalone))).toEqual(standalone);
    expect(centralWritePath(standalone, 'out', ['file'])).toBeUndefined();
    expect(centralWritePath(undefined, 'out', ['file'])).toBeUndefined();
  });

  it('keeps exactly the six write-enabled vendored copies byte-identical', () => {
    const source = readFileSync(new URL('../src/file-write-context.ts', import.meta.url), 'utf8');
    for (const name of ['browser-automation', 'kling', 'nano-banana', 'opus-video-clip', 'runway', 'computers']) {
      expect(readFileSync(new URL(`../../connectors/${name}/src/file-write-context.ts`, import.meta.url), 'utf8'), name).toBe(source);
    }
  });
});
