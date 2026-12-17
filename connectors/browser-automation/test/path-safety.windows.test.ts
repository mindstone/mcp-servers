import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createStagingDir,
  discardStagingDir,
  installStagedFile,
  fileIdOf,
} from '../src/path-safety.js';
import { ConnectorError } from '../src/types.js';

// An overwrite on Windows, with no injected failures. The temporary file is
// still open (through Node, which shares delete access) when it is renamed
// over the destination, and its mode is set through that handle afterwards.
// These run on the Windows CI runner (mcp-servers/.github/workflows/ci.yml,
// browser-automation-windows) and are skipped elsewhere.
describe.runIf(process.platform === 'win32')('installStagedFile — overwrite on Windows', () => {
  let workspace: string;
  let stagingDir: string;
  let stagingPath: string;
  let destPath: string;
  let holder: ChildProcess | undefined;

  function workspaceEntries(): string[] {
    return fs.readdirSync(workspace).filter((name) => name !== path.basename(stagingDir)).sort();
  }

  /** Overwrite the destination; returns the error, or undefined on success. */
  function overwrite(): unknown {
    try {
      installStagedFile(
        {
          destPath,
          canonicalParentDir: path.dirname(destPath),
          canonicalParentId: fileIdOf(fs.statSync(path.dirname(destPath))),
          stagingPath,
          stagingDir,
        },
        true,
      );
    } catch (err) {
      return err;
    }
    return undefined;
  }

  /**
   * Another program holding the destination open, as a PDF viewer would.
   * `share` is the .NET FileShare value it opens with. It says 'held' only
   * once the open has succeeded, and exits with 3 if the open fails, so a
   * test never runs without the file actually being held.
   */
  async function holdOpen(share: string): Promise<void> {
    const script =
      `try { $f = [System.IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', '${share}') } ` +
      `catch { [Console]::Error.WriteLine($_.Exception.Message); exit 3 }; ` +
      `[Console]::Out.WriteLine('held'); [Console]::Out.Flush(); ` +
      `[void][Console]::In.ReadLine(); $f.Close(); exit 0`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, HOLD_PATH: destPath },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    holder = child;
    await new Promise<void>((resolve, reject) => {
      let out = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes('held')) resolve();
      });
      child.on('error', reject);
      child.on('exit', (code) => reject(new Error(`holder exited early (${code})`)));
    });
  }

  /**
   * Lets go of the file. Fails if the holder had already exited (so the file
   * was not held for the whole overwrite) or exited with an error.
   */
  async function release(): Promise<void> {
    const child = holder;
    holder = undefined;
    if (!child) return;
    if (child.exitCode !== null) throw new Error(`holder exited before release (${child.exitCode})`);
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    child.stdin!.end('\n');
    const code = await exited;
    if (code !== 0) throw new Error(`holder exited with ${code}`);
  }

  /**
   * The overwrite either installed the new PDF, or failed with
   * OVERWRITE_FAILED and left the person's file as it was. Either way no
   * temporary file is left behind.
   */
  function expectReplacedOrKept(caught: unknown, label: string): void {
    // eslint-disable-next-line no-console
    console.log(
      `${label}: ${caught === undefined ? 'replaced' : `refused (${(caught as ConnectorError).code}: ${(caught as Error).message})`}`,
    );
    if (caught === undefined) {
      expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
    } else {
      expect(caught).toBeInstanceOf(ConnectorError);
      expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
      expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
    }
    expect(workspaceEntries()).toEqual(['page.pdf']);
  }

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-path-safety-win-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
    stagingDir = createStagingDir('browser-pdf-');
    stagingPath = path.join(stagingDir, 'page.pdf');
    fs.writeFileSync(stagingPath, 'new-pdf-bytes');
    destPath = path.join(workspace, 'page.pdf');
    fs.writeFileSync(destPath, 'original-bytes');
  });

  afterEach(async () => {
    await release();
    try { fs.chmodSync(destPath, 0o644); } catch { /* not there */ }
    discardStagingDir(stagingDir);
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('replaces an existing file, leaves it writable and leaves nothing else behind', () => {
    expect(overwrite()).toBeUndefined();

    expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
    fs.accessSync(destPath, fs.constants.W_OK);
    expect(workspaceEntries()).toEqual(['page.pdf']);
  });

  // ReadWrite: the holder does not share delete access, so Windows refuses
  // to replace the file while it is open. ReadWrite, Delete: it does, so the
  // rename may go through.
  it.each(['ReadWrite', 'ReadWrite, Delete'])(
    'keeps the file or replaces it whole while another program holds it open (FileShare %s)',
    async (share) => {
      await holdOpen(share);

      const caught = overwrite();

      expectReplacedOrKept(caught, `held open, FileShare ${share}`);
      if (share === 'ReadWrite') expect(caught).toBeInstanceOf(ConnectorError);

      await release();
      // Once the other program lets go, the overwrite works.
      expect(overwrite()).toBeUndefined();
      expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
      expect(workspaceEntries()).toEqual(['page.pdf']);
    },
    30_000,
  );

  it('keeps a read-only file or replaces it whole', () => {
    fs.chmodSync(destPath, 0o444);

    expectReplacedOrKept(overwrite(), 'read-only destination');
  });
});
