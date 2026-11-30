import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInMemoryTestClient, type McpTestClient } from '@mindstone/mcp-test-harness';
import { createServer } from '../src/server.js';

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
  upstream.mockClear();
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
    ? [{ location: ['output_path'], rawPath, canonicalPath, target: 'file' }] : [] } };
}
async function save(rawPath: string, canonicalPath: string, writes = true, overwrite = false) {
  return pair.client.callTool({ name: 'download_runway_output', arguments: { ...{ url: 'https://example.com/output.mp4' }, ['output_path']: rawPath, overwrite },
    _meta: metadata(rawPath, canonicalPath, writes) });
}
function expectSuccess(result: Awaited<ReturnType<typeof save>>) {
  const text = JSON.stringify(result);
  expect(result.isError, text).toBeFalsy();
  const content = result.content as { type: string; text?: string }[];
  expect(content.map(item => item.text ?? '').join('\n'), text).not.toMatch(/"ok"\s*:\s*false/);
}

describe('centrally authorised output saves', () => {
  // Red baseline sandbox refusal: Output path is outside the RUNWAY_DOWNLOAD_ROOT sandbox
  it('saves an authorised canonical destination outside the standalone sandbox', async () => {
    await connect();
    const destination = path.join(approved, 'output.png');
    const result = await save(destination, destination);
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('creates a missing authorised parent and saves the output there', async () => {
    await connect();
    const parent = path.join(approved, 'new-downloads', 'clips');
    const destination = path.join(parent, 'output.png');
    expect(fs.existsSync(parent)).toBe(false);
    expectSuccess(await save(destination, destination));
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('advertises write negotiation and the exact tool output declaration', async () => {
    await connect();
    expect(pair.client.getServerCapabilities()?.experimental?.['files/writeModes']).toEqual({ version: 1 });
    const listing = await pair.client.listTools();
    expect(listing.tools.find(tool => tool.name === 'download_runway_output')?._meta?.['files/writeOutputs']).toEqual({
      version: 1, outputs: [{ selector: ['output_path'], target: 'file', expandTilde: false }],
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

  });

  it.each([undefined, {}, { version: 1, mode: 'central', writes: 'invalid' }])('refuses missing or malformed negotiated request mode %s', async mode => {
    await connect();
    const destination = path.join(approved, 'blocked.png');
    const result = await pair.client.callTool({ name: 'download_runway_output', arguments: { ...{ url: 'https://example.com/output.mp4' }, ['output_path']: destination },
      ...(mode === undefined ? {} : { _meta: { 'files/writeMode': mode } }) });
    expect(JSON.stringify(result)).toMatch(/files\/writeMode|UNEXPECTED/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(upstream).not.toHaveBeenCalled();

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
    const result = await pair.client.callTool({ name: 'download_runway_output', arguments: { ...{ url: 'https://example.com/output.mp4' }, ['output_path']: destination },
      _meta: { 'files/writeMode': { version: 1, mode: 'standalone' } } });
    expectSuccess(result);
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it('uses host authority for a destination on the standalone sensitive-path deny-list', async () => {
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
    vi.stubEnv('MCP_WORKSPACE_PATH', base);
    vi.stubEnv('KLING_DOWNLOAD_ROOT', base);
    vi.stubEnv('RUNWAY_DOWNLOAD_ROOT', base);
    const destination = path.join(os.homedir(), '.ssh', 'fixture-output.png');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await connect();
    const standalone = await pair.client.callTool({ name: 'download_runway_output', arguments: { ...{ url: 'https://example.com/output.mp4' }, output_path: destination },
      _meta: { 'files/writeMode': { version: 1, mode: 'standalone' } } });
    expect(JSON.stringify(standalone)).toContain('OUTPUT_PATH_DENY_LISTED');
    expect(upstream).not.toHaveBeenCalled();
    expectSuccess(await save(destination, destination));
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });
});

describe('central overwrite', () => {
  it('replaces an existing regular file only when overwrite is true', async () => {
    await connect();
    const destination = path.join(approved, 'existing.png');
    fs.writeFileSync(destination, 'previous contents');
    expectSuccess(await save(destination, destination, true, true));
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });
});

describe('central parent errors', () => {
  it('returns the existing typed error when parent creation fails', async () => {
    await connect();
    const obstruction = path.join(approved, 'not-a-folder');
    fs.writeFileSync(obstruction, 'keep this file');
    const destination = path.join(obstruction, 'new-downloads', 'output.png');
    const result = await save(destination, destination);
    expect(JSON.parse((result.content as { text: string }[])[0].text).ok).toBe(false);
    expect(JSON.stringify(result)).toContain('OUTPUT_PARENT_NOT_FOUND');
    expect(fs.readFileSync(obstruction, 'utf8')).toBe('keep this file');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses a new parent reached through a symlink under the authorised folder', async () => {
    await connect();
    const moved = path.join(base, 'moved');
    fs.mkdirSync(moved);
    fs.symlinkSync(moved, path.join(approved, 'redirect'), 'junction');
    const destination = path.join(approved, 'redirect', 'new-downloads', 'output.png');
    const result = await save(destination, destination);
    expect(JSON.stringify(result)).toContain('OUTPUT_PARENT_NOT_FOUND');
    expect(fs.existsSync(path.join(moved, 'new-downloads', 'output.png'))).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('returns a typed error for a changed authorised parent', async () => {
    await connect();
    const moved = path.join(base, 'moved');
    fs.renameSync(approved, moved);
    fs.symlinkSync(moved, approved, 'junction');
    const destination = path.join(approved, 'output.png');
    const result = await save(destination, destination);
    expect(JSON.parse((result.content as { text: string }[])[0].text).ok).toBe(false);
    expect(JSON.stringify(result)).toContain('OUTPUT_PARENT_NOT_FOUND');
    expect(JSON.stringify(result)).not.toContain('ENOENT');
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
    const result = await save(destination, destination, true, true);
    expect(JSON.parse((result.content as { text: string }[])[0].text).ok).toBe(false);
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
