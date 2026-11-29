import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInMemoryTestClient, type McpTestClient } from '@mindstone/mcp-test-harness';
import { createServer } from '../src/server.js';
import { geminiFetch } from '../src/client.js';
import { MOCK_IMAGE_BASE64, createMockGeminiResponse } from './fixtures/nano-banana-data.js';
vi.mock('../src/client.js', () => ({ geminiFetch: vi.fn(async () => createMockGeminiResponse()) }));
vi.mock('../src/auth.js', async original => ({ ...await original<typeof import('../src/auth.js')>(), hasApiKey: () => true, getApiKey: () => 'mcp-test-key' }));
const bytes = Buffer.from(MOCK_IMAGE_BASE64, 'base64');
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
  upstream.mockClear();
  vi.mocked(geminiFetch).mockClear();
});
afterEach(async () => {
  await pair?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

async function connect(negotiated = true) {
  pair = await createInMemoryTestClient({ createServer: createServer, clientCapabilities: negotiated ? capabilities : {} });
  return pair;
}
function metadata(rawPath: string, canonicalPath: string, writes = true) {
  return { 'files/writeMode': { version: 1, mode: 'central', writes: writes
    ? [{ location: ['save_path'], rawPath, canonicalPath, target: 'parent' }] : [] } };
}
async function save(rawPath: string, canonicalPath: string, writes = true) {
  return pair.client.callTool({ name: 'nano_banana_generate', arguments: { ...{ prompt: 'A blue circle' }, ['save_path']: rawPath },
    _meta: metadata(rawPath, canonicalPath, writes) });
}
function expectSuccess(result: Awaited<ReturnType<typeof save>>) {
  const text = JSON.stringify(result);
  expect(result.isError, text).toBeFalsy();
  const content = result.content as { type: string; text?: string }[];
  expect(content.map(item => item.text ?? '').join('\n'), text).not.toMatch(/"ok"\s*:\s*false/);
}

describe('centrally authorised output saves', () => {
  // Red baseline sandbox refusal: Path must be within the workspace root
  it('saves an authorised canonical destination outside the standalone sandbox', async () => {
    await connect();
    const destination = path.join(approved, 'output.png');
    const result = await save(destination, approved);
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('advertises write negotiation and the exact tool output declaration', async () => {
    await connect();
    expect(pair.client.getServerCapabilities()?.experimental?.['files/writeModes']).toEqual({ version: 1 });
    const listing = await pair.client.listTools();
    expect(listing.tools.find(tool => tool.name === 'nano_banana_generate')?._meta?.['files/writeOutputs']).toEqual({
      version: 1, outputs: [{ selector: ['save_path'], target: 'parent', expandTilde: true }],
    });
  });

  it('writes an authorised workspace destination and preserves exclusive create', async () => {
    await connect();
    const destination = path.join(workspace, 'inside.png');
    expectSuccess(await save(destination, workspace));
    expect(fs.readFileSync(destination)).toEqual(bytes);
    const again = await save(destination, workspace);
    expect(JSON.stringify(again)).toMatch(/exists|SAVE_EXISTS|DESTINATION_EXISTS|EEXIST|FILE_EXISTS/);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('uses only the authorised canonical destination, never the raw alias', async () => {
    await connect();
    const destination = path.join(approved, 'output.png');
    const raw = path.join(workspace, 'output.png');
    expectSuccess(await save(raw, approved));
    expect(fs.readFileSync(destination)).toEqual(bytes);
    expect(fs.existsSync(raw)).toBe(false);
  });

  it('refuses an outside destination without host authority before upstream work', async () => {
    await connect();
    const destination = path.join(approved, 'blocked.png');
    const result = await save(destination, approved, false);
    expect(JSON.stringify(result)).toMatch(/concrete operand|UNEXPECTED/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
    expect(geminiFetch).not.toHaveBeenCalled();

  });

  it.each([undefined, {}, { version: 1, mode: 'central', writes: 'invalid' }])('refuses missing or malformed negotiated request mode %s', async mode => {
    await connect();
    const destination = path.join(approved, 'blocked.png');
    const result = await pair.client.callTool({ name: 'nano_banana_generate', arguments: { ...{ prompt: 'A blue circle' }, ['save_path']: destination },
      ...(mode === undefined ? {} : { _meta: { 'files/writeMode': mode } }) });
    expect(JSON.stringify(result)).toMatch(/files\/writeMode|UNEXPECTED/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
    expect(geminiFetch).not.toHaveBeenCalled();

  });

  it('retains standalone refusal even with unnegotiated forged central metadata', async () => {
    await connect(false);
    const destination = path.join(approved, 'blocked.png');
    const result = await save(destination, approved);
    expect(JSON.stringify(result)).toMatch(/sandbox|workspace root|outside the Library/);
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('keeps explicit negotiated standalone writes inside the sandbox', async () => {
    await connect();
    const folder = workspace;
    fs.mkdirSync(folder, { recursive: true });
    const destination = path.join(folder, 'standalone.png');
    const result = await pair.client.callTool({ name: 'nano_banana_generate', arguments: { ...{ prompt: 'A blue circle' }, ['save_path']: destination },
      _meta: { 'files/writeMode': { version: 1, mode: 'standalone' } } });
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it.each(['../output', '~/output'])('takes the host parent for standalone-refused traversal or tilde %s', async raw => {
    await connect();
    expectSuccess(await save(raw, approved));
    expect(fs.readFileSync(path.join(approved, 'output.png'))).toEqual(bytes);
  });

  it('does not introduce a disk save when save_path is omitted', async () => {
    await connect();
    const result = await pair.client.callTool({ name: 'nano_banana_generate', arguments: { prompt: 'A blue circle' },
      _meta: { 'files/writeMode': { version: 1, mode: 'central', writes: [] } } });
    expectSuccess(result);
    expect(fs.readdirSync(workspace)).toEqual([]);
  });

  it('declares and saves edited images through the same authorised parent', async () => {
    await connect();
    const source = path.join(workspace, 'source.png');
    const destination = path.join(approved, 'edited');
    fs.writeFileSync(source, bytes);
    const result = await pair.client.callTool({ name: 'nano_banana_edit', arguments: { source_image_path: source, prompt: 'Make it blue', save_path: destination },
      _meta: metadata(destination, approved) });
    expectSuccess(result);
    expect(fs.readFileSync(destination + '.png')).toEqual(bytes);
    const listing = await pair.client.listTools();
    expect(listing.tools.find(tool => tool.name === 'nano_banana_edit')?._meta?.['files/writeOutputs']).toEqual({
      version: 1, outputs: [{ selector: ['save_path'], target: 'parent', expandTilde: true }],
    });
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
    const result = await save(destination, approved);
    expect(result.isError).toBe(true);
    expect(fs.readFileSync(original, 'utf8')).toBe('keep this file');
    if (kind === 'directory') {
      expect(fs.lstatSync(destination).isDirectory()).toBe(true);
      expect(fs.readdirSync(destination)).toEqual([]);
    } else {
      expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(destination)).toBe(original);
    }
  });
});

describe('central tilde basenames', () => {
  it.each([['~', 'home'], ['~foo', 'foo'], ['~/', 'home']])('expands %s before taking the basename', async (raw, basename) => {
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const parent = raw === '~foo' ? home : base;
    await connect();
    expectSuccess(await save(raw, parent));
    expect(fs.readFileSync(path.join(parent, basename + '.png'))).toEqual(bytes);
    expect(fs.existsSync(path.join(parent, raw + '.png'))).toBe(false);
  });
});
