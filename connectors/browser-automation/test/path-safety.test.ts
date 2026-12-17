import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createStagingDir,
  discardStagingDir,
  installStagedFile,
  fileIdOf,
  stageUploadSource,
} from '../src/path-safety.js';
import { ConnectorError } from '../src/types.js';

describe('stageUploadSource — post-validation swap races', () => {
  let workspace: string;
  let stagingDir: string | undefined;

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-path-safety-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
  });

  afterEach(() => {
    if (stagingDir) discardStagingDir(stagingDir);
    stagingDir = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('refuses a leaf swapped for an escaping symlink between validation and open', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-upload-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'outside-secret');
      fs.writeFileSync(path.join(workspace, 'report.pdf'), 'workspace-bytes');
      stagingDir = createStagingDir('browser-upload-');

      // Simulate the attacker winning the validation→open race: the
      // validated leaf is replaced by a symlink escaping the workspace just
      // before the open. With O_NOFOLLOW the open itself fails (ELOOP);
      // without it the dev+inode re-resolution refuses the opened outside
      // file. Either way the refusal is UPLOAD_SOURCE_CHANGED.
      const swapBeforeOpen = ((p: fs.PathLike, flags: number, mode?: number) => {
        fs.rmSync(p as string, { force: true });
        fs.symlinkSync(outsideFile, p as string);
        return fs.openSync(p, flags, mode);
      }) as typeof fs.openSync;

      let caught: unknown;
      try {
        stageUploadSource('report.pdf', stagingDir, 0, swapBeforeOpen);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ConnectorError);
      expect((caught as ConnectorError).code).toBe('UPLOAD_SOURCE_CHANGED');
      // Nothing staged: the outside bytes must not reach the upload slot.
      expect(fs.readdirSync(path.join(stagingDir, '0'))).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses when the file is replaced (new inode) after open', () => {
    fs.writeFileSync(path.join(workspace, 'report.pdf'), 'workspace-bytes');
    stagingDir = createStagingDir('browser-upload-');

    const replaceAfterOpen = ((p: fs.PathLike, flags: number, mode?: number) => {
      const fd = fs.openSync(p, flags, mode);
      // Attacker replaces the validated file with different content in the
      // open→read window; the fd still points at the old inode while the
      // path now resolves to a new one.
      fs.rmSync(p as string, { force: true });
      fs.writeFileSync(p as string, 'REPLACED CONTENT');
      return fd;
    }) as typeof fs.openSync;

    let caught: unknown;
    try {
      stageUploadSource('report.pdf', stagingDir, 0, replaceAfterOpen);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).code).toBe('UPLOAD_SOURCE_CHANGED');
  });

  it('refuses when an intermediate directory is swapped for an escaping symlink before open', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-upload-outside-'));
    try {
      const reportsDir = path.join(workspace, 'reports');
      fs.mkdirSync(reportsDir);
      fs.writeFileSync(path.join(reportsDir, 'report.pdf'), 'workspace-bytes');
      fs.writeFileSync(path.join(outsideDir, 'report.pdf'), 'outside-secret');
      stagingDir = createStagingDir('browser-upload-');

      // O_NOFOLLOW constrains only the final component; an ancestor swap
      // redirects the open through the symlinked directory. The dev+inode
      // re-resolution must refuse it.
      const swapAncestorBeforeOpen = ((p: fs.PathLike, flags: number, mode?: number) => {
        fs.rmSync(reportsDir, { recursive: true, force: true });
        fs.symlinkSync(outsideDir, reportsDir);
        return fs.openSync(p, flags, mode);
      }) as typeof fs.openSync;

      let caught: unknown;
      try {
        stageUploadSource('reports/report.pdf', stagingDir, 0, swapAncestorBeforeOpen);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ConnectorError);
      expect((caught as ConnectorError).code).toBe('UPLOAD_SOURCE_CHANGED');
      expect(fs.readdirSync(path.join(stagingDir, '0'))).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without blocking on the open', () => {
    execFileSync('mkfifo', [path.join(workspace, 'pipe.fifo')]);
    stagingDir = createStagingDir('browser-upload-');

    let caught: unknown;
    try {
      stageUploadSource('pipe.fifo', stagingDir, 0);
    } catch (err) {
      caught = err;
    }

    // O_NONBLOCK lets the open return immediately and the fstat check then
    // refuses the FIFO — without it this open would block until a writer
    // appears, wedging the connector (this test would time out instead).
    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).code).toBe('NOT_A_REGULAR_FILE');
  });
});

describe('installStagedFile — overwrite onto a directory', () => {
  let workspace: string;
  let stagingDir: string | undefined;

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-path-safety-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
  });

  afterEach(() => {
    if (stagingDir) discardStagingDir(stagingDir);
    stagingDir = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('refuses with DESTINATION_IS_DIRECTORY instead of a raw filesystem error', () => {
    const destDir = path.join(workspace, 'page.pdf');
    fs.mkdirSync(destDir);
    fs.writeFileSync(path.join(destDir, 'keep.txt'), 'keep');
    stagingDir = createStagingDir('browser-pdf-');
    const stagingPath = path.join(stagingDir, 'page.pdf');
    fs.writeFileSync(stagingPath, 'pdf-bytes');

    let caught: unknown;
    try {
      installStagedFile(
        {
          destPath: destDir,
          canonicalParentDir: fs.realpathSync(workspace),
          canonicalParentId: fileIdOf(fs.statSync(workspace)),
          stagingPath,
          stagingDir,
        },
        true,
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).code).toBe('DESTINATION_IS_DIRECTORY');
    // The directory and its contents are untouched: nothing is ever deleted
    // to make room for the PDF.
    expect(fs.readFileSync(path.join(destDir, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('installs with overwrite when nothing is at the destination', () => {
    const destPath = path.join(workspace, 'page.pdf');
    stagingDir = createStagingDir('browser-pdf-');
    const stagingPath = path.join(stagingDir, 'page.pdf');
    fs.writeFileSync(stagingPath, 'pdf-bytes');

    // Nothing to replace is not an error: the rename simply creates the file.
    installStagedFile(
      {
        destPath,
        canonicalParentDir: fs.realpathSync(workspace),
        canonicalParentId: fileIdOf(fs.statSync(workspace)),
        stagingPath,
        stagingDir,
      },
      true,
    );

    expect(fs.readFileSync(destPath, 'utf8')).toBe('pdf-bytes');
  });
});

describe('installStagedFile — the existing file survives a failed overwrite', () => {
  let workspace: string;
  let stagingDir: string;
  let stagingPath: string;
  let destPath: string;

  /** What is in the destination folder, other than the private staging dir. */
  function workspaceEntries(): string[] {
    return fs.readdirSync(workspace).filter((name) => name !== path.basename(stagingDir)).sort();
  }

  function failWith(code: string): Error {
    return Object.assign(new Error(`${code}: simulated failure`), { code });
  }

  /** The real calls; a test overrides the one it makes fail. */
  const realOps = {
    copyFileSync: fs.copyFileSync,
    openSync: fs.openSync,
    writeSync: fs.writeSync,
    fsyncSync: fs.fsyncSync,
    renameSync: fs.renameSync,
  } as Parameters<typeof installStagedFile>[2] & object;

  /** The overwrite temp file in the destination folder, while it exists. */
  function tempFileIn(dir: string): string {
    const name = fs.readdirSync(dir).find((n) => n.startsWith('.browser-pdf-') && n.endsWith('.tmp'));
    if (!name) throw new Error('no temp file');
    return path.join(dir, name);
  }

  function install(overwrite: boolean, ops?: Parameters<typeof installStagedFile>[2]): void {
    installStagedFile(
      {
        destPath,
        canonicalParentDir: path.dirname(destPath),
        canonicalParentId: fileIdOf(fs.statSync(path.dirname(destPath))),
        stagingPath,
        stagingDir,
      },
      overwrite,
      ops,
    );
  }

  function installError(ops?: Parameters<typeof installStagedFile>[2]): unknown {
    try {
      install(true, ops);
    } catch (err) {
      return err;
    }
    return undefined;
  }

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-path-safety-')));
    vi.stubEnv('MCP_WORKSPACE_PATH', workspace);
    stagingDir = createStagingDir('browser-pdf-');
    stagingPath = path.join(stagingDir, 'page.pdf');
    fs.writeFileSync(stagingPath, 'new-pdf-bytes');
    destPath = path.join(workspace, 'page.pdf');
  });

  afterEach(() => {
    try { fs.chmodSync(stagingPath, 0o600); } catch { /* removed or never changed */ }
    discardStagingDir(stagingDir);
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  // A real failure, no injection: the new PDF cannot be read, so copying it
  // in fails after the old code had already deleted the existing file.
  // Root reads through 0o000 and Windows ignores the mode, so neither can
  // produce this failure.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the original bytes when the new PDF cannot be copied in',
    () => {
      fs.writeFileSync(destPath, 'original-bytes');
      fs.chmodSync(stagingPath, 0o000);

      const caught = installError();

      // The person's file comes first: it must survive.
      expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
      expect(caught).toBeInstanceOf(ConnectorError);
      expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
      expect(workspaceEntries()).toEqual(['page.pdf']);
    },
  );

  it('keeps the original bytes and removes the partial copy when the disk fills mid-copy', () => {
    fs.writeFileSync(destPath, 'original-bytes');
    const ops = {
      ...realOps,
      writeSync: ((fd: number, buffer: Buffer) => {
        fs.writeSync(fd, buffer, 0, 5); // a partial write, then the disk is full
        throw failWith('ENOSPC');
      }) as typeof fs.writeSync,
    };

    const caught = installError(ops);

    // The person's file comes first: it must survive.
    expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
    expect((caught as ConnectorError).message).toContain('left unchanged');
    expect(workspaceEntries()).toEqual(['page.pdf']);
  });

  // Some filesystems (a network drive over its quota) accept every write and
  // report the failure only when the data is flushed to disk.
  it('keeps the original bytes when the flush to disk fails after the writes succeeded', () => {
    fs.writeFileSync(destPath, 'original-bytes');
    const ops = {
      ...realOps,
      fsyncSync: (() => {
        throw failWith('EDQUOT');
      }) as typeof fs.fsyncSync,
    };

    const caught = installError(ops);

    expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
    expect(workspaceEntries()).toEqual(['page.pdf']);
  });

  // The folder keeps its path and identity, but entries in it can no longer
  // be looked up, so cleanup cannot tell whether the temp file is still there.
  // Root ignores the missing search permission, and Windows has none.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says on stderr when it cannot check the temp file during cleanup',
    () => {
      fs.writeFileSync(destPath, 'original-bytes');
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const ops = {
          ...realOps,
          writeSync: (() => {
            fs.chmodSync(workspace, 0o600);
            throw failWith('ENOSPC');
          }) as typeof fs.writeSync,
        };

        const caught = installError(ops);

        expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('it could not be checked'));
      } finally {
        fs.chmodSync(workspace, 0o700);
        errorLog.mockRestore();
      }
      expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
    },
  );

  // An NFS server that restarts before replying can carry out the rename and
  // still report it failed when the request is sent again.
  it('treats a rename that took effect but reported an error as saved, and says so on stderr', () => {
    fs.writeFileSync(destPath, 'original-bytes');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ops = {
        ...realOps,
        renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
          fs.renameSync(from, to);
          throw failWith('ENOENT');
        }) as typeof fs.renameSync,
      };

      expect(installError(ops)).toBeUndefined();

      expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
      expect(workspaceEntries()).toEqual(['page.pdf']);
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('the new PDF is in place'));
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each(['EBUSY', 'EPERM', 'EACCES'])(
    'keeps the original and removes the new copy when replacing it fails with %s (a file open elsewhere on Windows)',
    (code) => {
      fs.writeFileSync(destPath, 'original-bytes');
      const ops = {
        ...realOps,
        renameSync: () => {
          throw failWith(code);
        },
      };

      const caught = installError(ops);

      // The person's file comes first: it must survive.
      expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
      expect(caught).toBeInstanceOf(ConnectorError);
      expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
      expect((caught as ConnectorError).resolution).toContain('open');
      expect(workspaceEntries()).toEqual(['page.pdf']);
    },
  );

  it('leaves alone an entry that already holds the temp file name', () => {
    fs.writeFileSync(destPath, 'original-bytes');
    let tempName = '';
    const ops = {
      ...realOps,
      openSync: ((p: fs.PathLike, flags: string, mode?: number) => {
        // Someone else's entry at the random temp name: exclusive-create refuses it.
        tempName = path.basename(String(p));
        fs.writeFileSync(p, 'someone-elses-bytes');
        return fs.openSync(p, flags, mode);
      }) as typeof fs.openSync,
    };

    const caught = installError(ops);

    expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
    expect(fs.readFileSync(path.join(workspace, tempName), 'utf8')).toBe('someone-elses-bytes');
    expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
  });

  it('refuses to rename when the destination folder is moved outside the workspace during the copy', () => {
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-pdf-outside-')));
    const reportsDir = path.join(workspace, 'reports');
    const movedDir = path.join(outsideDir, 'reports');
    fs.mkdirSync(reportsDir);
    fs.writeFileSync(path.join(reportsDir, 'page.pdf'), 'original-bytes');
    destPath = path.join(reportsDir, 'page.pdf');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ops = {
        ...realOps,
        writeSync: ((fd: number, buffer: Buffer, offset: number, length: number) => {
          const written = fs.writeSync(fd, buffer, offset, length);
          // The approved folder, temp file and all, moves outside the
          // workspace, and a symlink to it takes its place: the rename
          // would now land outside the approved folder.
          fs.renameSync(reportsDir, movedDir);
          fs.symlinkSync(movedDir, reportsDir);
          return written;
        }) as typeof fs.writeSync,
      };

      const caught = installError(ops);

      expect(fs.readFileSync(path.join(movedDir, 'page.pdf'), 'utf8')).toBe('original-bytes');
      expect((caught as ConnectorError).code).toBe('PATH_OUTSIDE_WORKSPACE');
      // The temp file is not removed through the redirected folder; that is said.
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('left behind'));
    } finally {
      errorLog.mockRestore();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses to rename when another folder takes the destination folder\'s place during the copy', () => {
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-pdf-outside-')));
    const reportsDir = path.join(workspace, 'reports');
    const movedDir = path.join(outsideDir, 'reports');
    fs.mkdirSync(reportsDir);
    fs.writeFileSync(path.join(reportsDir, 'page.pdf'), 'original-bytes');
    destPath = path.join(reportsDir, 'page.pdf');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ops = {
        ...realOps,
        writeSync: ((fd: number, buffer: Buffer, offset: number, length: number) => {
          const written = fs.writeSync(fd, buffer, offset, length);
          // The approved folder moves away and a new, empty folder is made at
          // its path: same canonical path, different folder.
          fs.renameSync(reportsDir, movedDir);
          fs.mkdirSync(reportsDir);
          return written;
        }) as typeof fs.writeSync,
      };

      const caught = installError(ops);

      expect((caught as ConnectorError).code).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(fs.readdirSync(reportsDir)).toEqual([]);
      expect(fs.readFileSync(path.join(movedDir, 'page.pdf'), 'utf8')).toBe('original-bytes');
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('left behind'));
    } finally {
      errorLog.mockRestore();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('neither installs nor removes an entry swapped in at the temp file\'s name during the copy', () => {
    fs.writeFileSync(destPath, 'original-bytes');
    const decoy = path.join(workspace, 'decoy.pdf');
    fs.writeFileSync(decoy, 'decoy-bytes');
    let tempPath = '';
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ops = {
        ...realOps,
        writeSync: ((fd: number, buffer: Buffer, offset: number, length: number) => {
          const written = fs.writeSync(fd, buffer, offset, length);
          // Another process replaces the temp file with a link to a file of its choosing.
          tempPath = tempFileIn(workspace);
          fs.unlinkSync(tempPath);
          fs.symlinkSync(decoy, tempPath, 'file');
          return written;
        }) as typeof fs.writeSync,
      };

      const caught = installError(ops);

      expect((caught as ConnectorError).code).toBe('OVERWRITE_FAILED');
      expect(fs.lstatSync(destPath).isFile()).toBe(true);
      expect(fs.readFileSync(destPath, 'utf8')).toBe('original-bytes');
      // The swapped-in entry is not ours, so it is left where it is.
      expect(fs.lstatSync(tempPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(decoy, 'utf8')).toBe('decoy-bytes');
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('another entry took its name'));
    } finally {
      errorLog.mockRestore();
    }
  });

  // Windows does not carry POSIX permission bits.
  it.skipIf(process.platform === 'win32')(
    'writes the temp file owner-only, and gives the installed PDF the staged file\'s mode',
    () => {
      fs.writeFileSync(destPath, 'original-bytes');
      fs.chmodSync(stagingPath, 0o644);
      let tempMode = -1;
      const ops = {
        ...realOps,
        writeSync: ((fd: number, buffer: Buffer, offset: number, length: number) => {
          tempMode = fs.statSync(tempFileIn(workspace)).mode & 0o777;
          return fs.writeSync(fd, buffer, offset, length);
        }) as typeof fs.writeSync,
      };

      install(true, ops);

      // Before it is installed, no one else can read the new PDF, even in a shared folder.
      expect(tempMode).toBe(0o600);
      expect(fs.statSync(destPath).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
      expect(workspaceEntries()).toEqual(['page.pdf']);
    },
  );

  it('replaces an existing file with the new PDF and leaves nothing else behind', () => {
    fs.writeFileSync(destPath, 'original-bytes');

    install(true);

    expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
    expect(workspaceEntries()).toEqual(['page.pdf']);
  });

  it('replaces a symlink at the destination instead of writing through it', () => {
    const linkTarget = path.join(workspace, 'other.pdf');
    fs.writeFileSync(linkTarget, 'other-bytes');
    fs.symlinkSync(linkTarget, destPath, 'file');

    install(true);

    expect(fs.lstatSync(destPath).isFile()).toBe(true);
    expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
    expect(fs.readFileSync(linkTarget, 'utf8')).toBe('other-bytes');
  });

  it('installs a new file, with and without overwrite', () => {
    install(false);
    expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');

    fs.unlinkSync(destPath);
    install(true);
    expect(fs.readFileSync(destPath, 'utf8')).toBe('new-pdf-bytes');
    expect(workspaceEntries()).toEqual(['page.pdf']);
  });
});
