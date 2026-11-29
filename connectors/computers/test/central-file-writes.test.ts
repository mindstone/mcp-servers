import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInMemoryTestClient, type McpTestClient } from '@mindstone/mcp-test-harness';
import { createServer } from '../src/server.js';
import { Computers } from '../src/computers.js';
import type { Provider } from '../src/provider.js';
const provider: Provider = {
  id: 'fly', label: 'Example provider', user: 'root', home: '/root', execLimitSec: 30, idleShutdown: null,
  check: async () => 'ready', list: async () => [], create: async () => { throw new Error('unused'); },
  start: async () => undefined, stop: async () => undefined, remove: async () => undefined,
  exec: vi.fn(async () => ({ exitCode: 0, stdout: String(bytes.length), stderr: '' })),
  upload: vi.fn(), download: vi.fn(async () => bytes),
};
const bytes = Buffer.from('Acme generated output');
let base: string;
let workspace: string;
let approved: string;
let pair: McpTestClient;
const upstream = vi.fn(async () => new Response(new Uint8Array(bytes)));
const capabilities = { experimental: { 'files/writeModes': { version: 1 } } };

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'central-write-')));
  workspace = path.join(base, 'workspace');
  approved = path.join(base, 'approved');
  fs.mkdirSync(workspace);
  fs.mkdirSync(approved);
  vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
  vi.stubEnv('RUNWAY_DOWNLOAD_ROOT', workspace);
  vi.stubEnv('MCP_HOST_BRIDGE_STATE', '');
  vi.stubGlobal('fetch', upstream);
  vi.spyOn(Computers.prototype, 'ready').mockResolvedValue({ provider, computer: { provider: 'fly', id: 'synthetic', name: 'acme', state: 'running' } });
  upstream.mockClear();
  vi.mocked(provider.download).mockClear();
});
afterEach(async () => {
  await pair?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

async function connect(negotiated = true) {
  pair = await createInMemoryTestClient({ createServer: () => createServer({}), clientCapabilities: negotiated ? capabilities : {} });
  return pair;
}
function metadata(rawPath: string, canonicalPath: string, writes = true) {
  return { 'files/writeMode': { version: 1, mode: 'central', writes: writes
    ? [{ location: ['library_path'], rawPath, canonicalPath, target: 'file' }] : [] } };
}
async function save(rawPath: string, canonicalPath: string, writes = true) {
  return pair.client.callTool({ name: 'computer_copy_out', arguments: { ...{ computer: 'acme', source: 'report.bin' }, ['library_path']: rawPath },
    _meta: metadata(rawPath, canonicalPath, writes) });
}
function expectSuccess(result: Awaited<ReturnType<typeof save>>) {
  const text = JSON.stringify(result);
  expect(result.isError, text).toBeFalsy();
  const content = result.content as { type: string; text?: string }[];
  expect(content.map(item => item.text ?? '').join('\n'), text).not.toMatch(/"ok"\s*:\s*false/);
}

describe('centrally authorised output saves', () => {
  // Red baseline sandbox refusal: is outside the Library
  it('saves an authorised canonical destination outside the standalone sandbox', async () => {
    await connect();
    const destination = path.join(approved, 'output.png');
    const result = await save(destination, destination);
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('advertises write negotiation and the exact tool output declaration', async () => {
    await connect();
    expect(pair.client.getServerCapabilities()?.experimental?.['files/writeModes']).toEqual({ version: 1 });
    const listing = await pair.client.listTools();
    expect(listing.tools.find(tool => tool.name === 'computer_copy_out')?._meta?.['files/writeOutputs']).toEqual({
      version: 1, outputs: [{ selector: ['library_path'], target: 'file', expandTilde: false }],
    });
  });

  it('writes an authorised workspace destination and preserves exclusive create', async () => {
    await connect();
    const destination = path.join(workspace, 'inside.png');
    expectSuccess(await save(destination, destination));
    expect(fs.readFileSync(destination)).toEqual(bytes);
    const again = await save(destination, destination);
    expect(JSON.stringify(again)).toMatch(/exists|SAVE_EXISTS|DESTINATION_EXISTS|EEXIST|FILE_EXISTS/);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('uses only the authorised canonical destination, never the raw alias', async () => {
    await connect();
    const destination = path.join(approved, 'output.png');
    const raw = path.join(workspace, 'output.png');
    expectSuccess(await save(raw, destination));
    expect(fs.readFileSync(destination)).toEqual(bytes);
    expect(fs.existsSync(raw)).toBe(false);
  });

  it('refuses an outside destination without host authority before upstream work', async () => {
    await connect();
    const destination = path.join(approved, 'blocked.png');
    const result = await save(destination, destination, false);
    expect(JSON.stringify(result)).toMatch(/concrete operand|UNEXPECTED/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
    expect(Computers.prototype.ready).not.toHaveBeenCalled();
    expect(provider.download).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { version: 1, mode: 'central', writes: 'invalid' }])('refuses missing or malformed negotiated request mode %s', async mode => {
    await connect();
    const destination = path.join(approved, 'blocked.png');
    const result = await pair.client.callTool({ name: 'computer_copy_out', arguments: { ...{ computer: 'acme', source: 'report.bin' }, ['library_path']: destination },
      ...(mode === undefined ? {} : { _meta: { 'files/writeMode': mode } }) });
    expect(JSON.stringify(result)).toMatch(/files\/writeMode|UNEXPECTED/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
    expect(Computers.prototype.ready).not.toHaveBeenCalled();
    expect(provider.download).not.toHaveBeenCalled();
  });

  it('retains standalone refusal even with unnegotiated forged central metadata', async () => {
    await connect(false);
    const destination = path.join(approved, 'blocked.png');
    const result = await save(destination, destination);
    expect(JSON.stringify(result)).toMatch(/sandbox|workspace root|outside the Library/);
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('keeps explicit negotiated standalone writes inside the sandbox', async () => {
    await connect();
    const folder = workspace;
    fs.mkdirSync(folder, { recursive: true });
    const destination = path.join(folder, 'standalone.png');
    const result = await pair.client.callTool({ name: 'computer_copy_out', arguments: { ...{ computer: 'acme', source: 'report.bin' }, ['library_path']: destination },
      _meta: { 'files/writeMode': { version: 1, mode: 'standalone' } } });
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });
});

describe('central parent errors', () => {
  it.each(['missing', 'changed'])('returns a typed error for a %s authorised parent', async state => {
    await connect();
    if (state === 'missing') {
      fs.rmdirSync(approved);
    } else {
      const moved = path.join(base, 'moved');
      fs.renameSync(approved, moved);
      fs.symlinkSync(moved, approved, 'junction');
    }
    const destination = path.join(approved, 'output.png');
    const result = await save(destination, destination);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('NO_FOLDER');
    expect(JSON.stringify(result)).not.toContain('ENOENT');
    expect(JSON.stringify(result)).not.toContain('Library');
    expect(fs.existsSync(destination)).toBe(false);
  });
});

describe('central target types', () => {
  it.each(['directory', 'symlink'])('still refuses an existing %s target', async kind => {
    await connect();
    const destination = path.join(approved, 'existing.png');
    const original = path.join(base, 'original.png');
    fs.writeFileSync(original, 'keep this file');
    if (kind === 'directory') fs.mkdirSync(destination);
    else fs.symlinkSync(original, destination, 'file');
    const result = await save(destination, destination);
    expect(result.isError).toBe(true);
    expect(fs.readFileSync(original, 'utf8')).toBe('keep this file');
    if (kind === 'directory') {
      expect(fs.lstatSync(destination).isDirectory()).toBe(true);
      expect(fs.readdirSync(destination)).toEqual([]);
    } else {
      expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(destination)).toBe(original);
    }
    expect(JSON.stringify(result)).not.toContain('Library');
  });
});

describe('central copy error wording', () => {
  it('reports write failures without referring to the Library', async () => {
    await connect();
    const destination = path.join(approved, 'x'.repeat(300));
    const result = await save(destination, destination);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('WRITE_FAILED');
    expect(JSON.stringify(result)).not.toContain('Library');
  });
});
