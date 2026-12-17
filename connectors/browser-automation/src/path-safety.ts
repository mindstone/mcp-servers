import { centralWritePath, isAuthorisedWriteParent, type FileWriteContext } from './file-write-context.js';
import { centralReadPath, type FileReadContext } from './file-read-context.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import { ConnectorError } from './types.js';
import { wrapUntrusted } from './untrusted-content.js';

/** A path the model passed (it may come from a page), as it may appear in an error the model reads. */
function untrustedPath(p: string): string {
  return wrapUntrusted(p, 'browser-automation:path') as string;
}

export type ResolveResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

/**
 * Derive the canonical workspace root for files the connector reads from or
 * writes to on behalf of the model (`browser_pdf` output, `browser_upload`
 * sources).
 *
 * Mirrors the pandadoc connector's sandbox helper:
 *   - Use `MCP_WORKSPACE_PATH` if set and non-empty, else `os.tmpdir()`.
 *   - The root is canonicalised through `fs.realpathSync` so the prefix
 *     checks are stable on platforms where the tmpdir itself is reached
 *     through a symlink (macOS: `/tmp` → `/private/tmp`).
 *   - If `realpathSync` fails (e.g. the env var points at a non-existent
 *     directory), FAIL CLOSED: a root we cannot canonicalise makes every
 *     downstream containment check unreliable, so file operations are
 *     refused. The failed pre-check is made observable via a stderr warning.
 */
export function getWorkspaceRoot(): string {
  const envRoot = process.env.MCP_WORKSPACE_PATH;
  const explicit = Boolean(envRoot && envRoot.trim());
  const raw = explicit ? envRoot!.trim() : os.tmpdir();
  const lexical = path.resolve(raw);
  try {
    return fs.realpathSync(lexical);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(
      `[browser-automation] Workspace root ${JSON.stringify(lexical)} cannot be canonicalised (${reason}); refusing file operations.`,
    );
    throw new ConnectorError(
      explicit
        ? `MCP_WORKSPACE_PATH (${lexical}) cannot be resolved: ${reason}`
        : `System temp directory (${lexical}) cannot be resolved: ${reason}`,
      'WORKSPACE_ROOT_UNAVAILABLE',
      'Set MCP_WORKSPACE_PATH to an existing directory the process can read, or unset it to use the system temp directory.',
    );
  }
}

/**
 * Canonicalise the deepest existing ancestor of an absolute path and
 * re-append the missing tail. This lets the lexical-prefix containment check
 * accept in-workspace paths supplied via a symlinked alias of the workspace
 * root (e.g. `/tmp` → `/private/tmp` on macOS) while still rejecting `..`
 * traversal and out-of-root absolutes deterministically WITHOUT requiring
 * the leaf to exist.
 */
function canonicalisePrefix(absoluteLexical: string): string {
  const tail: string[] = [];
  let cur = absoluteLexical;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return absoluteLexical;
    }
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function isInsideRoot(p: string, root: string): boolean {
  return p === root || p.startsWith(root + path.sep);
}

function absolutise(inputPath: string, root: string): string {
  const expanded = inputPath.startsWith('~')
    ? path.join(os.homedir(), inputPath.slice(1))
    : inputPath;
  // Relative inputs resolve against the workspace root — an MCP server's
  // process cwd is unpredictable, so anchoring anywhere else would be
  // arbitrary. Absolute inputs must still land inside the root.
  return path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(root, expanded);
}

/**
 * Validate that `inputPath` resolves to a real file inside the workspace
 * root, even after symlink resolution (for `browser_upload` sources).
 * Returns the canonical path on success.
 */
export function resolveWorkspaceReadPath(inputPath: string): ResolveResult {
  const root = getWorkspaceRoot();
  const lexical = absolutise(inputPath, root);

  const canonicalCandidate = canonicalisePrefix(lexical);
  if (!isInsideRoot(canonicalCandidate, root)) {
    return { ok: false, error: `file_path is outside the workspace sandbox root (${root}). Got: ${untrustedPath(inputPath)}` };
  }

  let canonical: string;
  try {
    canonical = fs.realpathSync(lexical);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: `File not found: ${untrustedPath(inputPath)}` };
    }
    throw err;
  }

  if (!isInsideRoot(canonical, root)) {
    return {
      ok: false,
      error:
        `file_path resolves outside the workspace sandbox root (${root}); ` +
        `symlinks may not escape the workspace. Got: ${untrustedPath(inputPath)}`,
    };
  }

  return { ok: true, path: canonical };
}

/**
 * Validate that `inputPath` is a safe WRITE target inside the workspace
 * root (for `browser_pdf` output). The leaf need not exist yet; when it
 * does exist it must not be a symlink escaping the workspace.
 */
export function resolveWorkspaceWritePath(inputPath: string): ResolveResult {
  const root = getWorkspaceRoot();
  const lexical = absolutise(inputPath, root);

  // Deepest-existing-ancestor canonicalisation catches `..` traversal,
  // out-of-root absolutes, and symlinked intermediate directories pointing
  // outside the root — all without requiring the leaf file to exist.
  const canonicalCandidate = canonicalisePrefix(lexical);
  if (!isInsideRoot(canonicalCandidate, root)) {
    return { ok: false, error: `file_path is outside the workspace sandbox root (${root}). Got: ${untrustedPath(inputPath)}` };
  }

  // If the leaf itself exists as a symlink, resolve it too so a planted
  // symlink cannot redirect the write outside the workspace.
  try {
    const canonicalLeaf = fs.realpathSync(lexical);
    if (!isInsideRoot(canonicalLeaf, root)) {
      return {
        ok: false,
        error:
          `file_path resolves outside the workspace sandbox root (${root}); ` +
          `symlinks may not escape the workspace. Got: ${untrustedPath(inputPath)}`,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  return { ok: true, path: canonicalCandidate };
}

const STAGING_DIR_MODE = 0o700;
const STAGING_FILE_MODE = 0o600;
const COPY_CHUNK_BYTES = 1024 * 1024;

/**
 * Create a fresh, unpredictable staging directory directly under the
 * canonical workspace root (mode 0700). Because it is created atomically
 * with a random suffix, another local principal cannot pre-create, rename,
 * or symlink-swap any component of paths inside it — which is what makes a
 * staged file swap-proof between our write and the agent-browser CLI's
 * later open. The validated user-supplied pathname is never re-trusted.
 */
export function createStagingDir(prefix: string): string {
  const root = getWorkspaceRoot();
  const dir = fs.mkdtempSync(path.join(root, prefix));
  fs.chmodSync(dir, STAGING_DIR_MODE);
  return dir;
}

/** Best-effort removal of a staging directory and everything in it. */
export function discardStagingDir(stagingDir: string): void {
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

function sanitiseBasename(p: string, fallback: string): string {
  const base = path.basename(p);
  return base === '' || base === '.' || base === '..' ? fallback : base;
}

/**
 * A post-validation swap raced the upload source. Distinct from
 * PATH_OUTSIDE_WORKSPACE: the path WAS inside the workspace at validation
 * time, so retrying can succeed.
 */
function uploadSourceChangedError(inputPath: string, central = false): ConnectorError {
  return new ConnectorError(
    `file_path changed while it was being validated: ${untrustedPath(inputPath)}`,
    'UPLOAD_SOURCE_CHANGED',
    central
      ? 'The file changed after it was approved. Try again. If this keeps happening, check whether another program is moving or replacing it.'
      : 'Retry the call, or pass a path to a regular file inside the workspace directory.',
  );
}

/**
 * Stage one `browser_upload` source into `stagingDir` and return the path
 * the CLI should consume.
 *
 * The source is validated inside the workspace root, then opened EXACTLY
 * ONCE with O_NOFOLLOW — a leaf swapped for a symlink between validation
 * and open fails with ELOOP instead of being followed outside the
 * workspace — and O_NONBLOCK, so a planted FIFO cannot wedge the connector
 * by blocking the open until a writer appears. The fd is fstat-verified to
 * be a regular file (directories, FIFOs, sockets, and devices pass
 * realpathSync but must not become upload payloads), then bound to a fresh
 * confined resolution of the path by dev+inode — an intermediate directory
 * (or, on platforms without O_NOFOLLOW, the leaf itself) swapped for a
 * symlink after validation redirects the resolution to a different inode
 * and is refused. The content is streamed through the same fd into a
 * private staging slot carrying over only the requested basename, so the
 * CLI never re-opens the validated pathname and a post-validation swap of
 * the original cannot redirect the upload.
 *
 * `openFile` is injectable for adversarial tests only; production callers
 * use the default `fs.openSync`.
 */
export function stageUploadSource(
  inputPath: string,
  stagingDir: string,
  index: number,
  openFile: typeof fs.openSync = fs.openSync,
  context?: FileReadContext,
): string {
  const allowedPath = centralReadPath(context, inputPath, ['file_paths', index]);
  const resolved = allowedPath === undefined ? resolveWorkspaceReadPath(inputPath) : { ok: true as const, path: allowedPath };
  if (!resolved.ok) {
    throw new ConnectorError(
      resolved.error,
      'PATH_OUTSIDE_WORKSPACE',
      'Pass file paths inside the workspace directory (MCP_WORKSPACE_PATH, or the system temp directory when unset).',
    );
  }

  const slot = path.join(stagingDir, String(index));
  fs.mkdirSync(slot, { mode: STAGING_DIR_MODE });
  const stagingPath = path.join(slot, sanitiseBasename(resolved.path, `upload-${index}`));

  // O_NOFOLLOW: resolved.path is canonical (no symlinks at validation
  // time), so a symlink at the leaf here can only be a post-validation
  // swap — refuse instead of following it outside the workspace.
  // O_NONBLOCK: opening a FIFO O_RDONLY would otherwise block until a
  // writer appears, letting a planted pipe wedge the connector; for
  // regular files O_NONBLOCK is a no-op. (Either flag is undefined on
  // platforms without it, where the composition degrades to a plain
  // O_RDONLY — the dev+inode re-resolution below still refuses a swap
  // there.)
  let inFd: number;
  try {
    inFd = openFile(
      resolved.path,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ConnectorError(
        `File not found: ${untrustedPath(inputPath)}`,
        'PATH_OUTSIDE_WORKSPACE',
        'Pass file paths inside the workspace directory (MCP_WORKSPACE_PATH, or the system temp directory when unset).',
      );
    }
    if (
      code === 'ELOOP' || code === 'EMLINK' || code === 'EFTYPE' ||
      code === 'EISDIR' || code === 'EPERM' || code === 'EACCES'
    ) {
      // ELOOP/EMLINK/EFTYPE: the validated leaf was swapped for a symlink
      // before we could open it (the O_NOFOLLOW errno varies by platform).
      // EISDIR/EPERM/EACCES: swapped for a directory or an unreadable
      // object. Either way, refuse rather than read.
      throw uploadSourceChangedError(inputPath, allowedPath !== undefined);
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(inFd);
    if (!stat.isFile()) {
      throw new ConnectorError(
        `file_path is not a regular file: ${untrustedPath(inputPath)}`,
        'NOT_A_REGULAR_FILE',
        'Pass a path to a regular file inside the workspace directory.',
      );
    }
    // An intermediate directory swapped for a symlink after validation
    // could have redirected the open itself (O_NOFOLLOW constrains only
    // the final component), so bind the descriptor to a fresh confined
    // resolution: the path must still resolve inside the workspace to the
    // SAME dev+inode we opened. Bytes are read through the fd below, so a
    // swap landing after this check cannot change the uploaded content.
    const recheck = allowedPath === undefined ? resolveWorkspaceReadPath(inputPath) : { ok: true as const, path: allowedPath };
    let fresh: fs.Stats | undefined;
    if (recheck.ok) {
      try {
        if (allowedPath === undefined || fs.realpathSync(allowedPath) === allowedPath) fresh = fs.statSync(recheck.path);
      } catch {
        fresh = undefined; // resolution failed — refuse below
      }
    }
    if (!fresh || fresh.dev !== stat.dev || fresh.ino !== stat.ino) {
      throw uploadSourceChangedError(inputPath, allowedPath !== undefined);
    }
    const outFd = fs.openSync(stagingPath, 'wx', STAGING_FILE_MODE);
    try {
      const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let bytesRead: number;
      do {
        bytesRead = fs.readSync(inFd, chunk, 0, chunk.length, null);
        if (bytesRead > 0) fs.writeSync(outFd, chunk, 0, bytesRead);
      } while (bytesRead > 0);
    } finally {
      fs.closeSync(outFd);
    }
  } finally {
    fs.closeSync(inFd);
  }
  return stagingPath;
}

export interface PdfStagingTarget {
  /** Validated final destination for the PDF. */
  destPath: string;
  /**
   * Canonical realpath of destPath's parent directory, pinned at validation
   * time (the parent is created before the CLI runs). installStagedFile
   * re-verifies it before writing, so an intermediate directory swapped to
   * a symlink during the CLI call is refused instead of followed outside
   * the workspace.
   */
  canonicalParentDir: string;
  /**
   * Device and inode of that parent, pinned with it. A different directory
   * put at the same path (the approved one renamed away, a new one made in
   * its place) has the same canonical path but not this identity.
   */
  canonicalParentId: FileId;
  /** Private staging path the CLI should write to. */
  stagingPath: string;
  /** Remove with discardStagingDir once installed (or on failure). */
  stagingDir: string;
}

/**
 * Resolve the `browser_pdf` destination and prepare a private staging
 * target. The CLI writes into the staging path — never the validated
 * pathname — so an attacker cannot redirect the write by swapping an
 * intermediate directory or leaf after validation.
 *
 * An existing destination is refused up front unless `overwrite` was
 * explicitly requested; installStagedFile enforces the same invariant
 * race-safely with exclusive-create at install time.
 */
export function createPdfStagingTarget(filePath: string, overwrite: boolean, context?: FileWriteContext): PdfStagingTarget {
  const allowed = centralWritePath(context, filePath, ['file_path']);
  const resolved = allowed === undefined ? resolveWorkspaceWritePath(filePath) : { ok: true as const, path: allowed };
  if (!resolved.ok) {
    throw new ConnectorError(
      resolved.error,
      'PATH_OUTSIDE_WORKSPACE',
      'Pass a file path inside the workspace directory (MCP_WORKSPACE_PATH, or the system temp directory when unset).',
    );
  }

  if (!overwrite && fs.existsSync(resolved.path)) {
    throw new ConnectorError(
      `file_path already exists: ${untrustedPath(filePath)}`,
      'FILE_EXISTS',
      'Pass overwrite: true to replace the existing file, or choose a different file_path.',
    );
  }

  // Create the parent directory NOW, before the multi-second CLI call, and
  // pin its canonical identity. resolved.path is canonical, so the realpath
  // of the freshly prepared parent must equal it exactly; a mismatch means
  // a component changed under us and the destination cannot be trusted.
  const parentDir = path.dirname(resolved.path);
  fs.mkdirSync(parentDir, { recursive: true });
  const canonicalParentDir = allowed === undefined
    ? fs.realpathSync(parentDir)
    : isAuthorisedWriteParent(parentDir) ? parentDir : undefined;
  if (canonicalParentDir !== parentDir) {
    throw new ConnectorError(
      `file_path parent directory changed while it was being prepared: ${untrustedPath(filePath)}`,
      'PATH_OUTSIDE_WORKSPACE',
      'Retry the call, or choose a different file_path inside the workspace directory.',
    );
  }

  const canonicalParentId = fileIdOf(fs.statSync(canonicalParentDir));
  const stagingDir = createStagingDir('browser-pdf-');
  return {
    destPath: resolved.path,
    canonicalParentDir,
    canonicalParentId,
    stagingPath: path.join(stagingDir, sanitiseBasename(resolved.path, 'page.pdf')),
    stagingDir,
  };
}

/** The filesystem calls installStagedFile makes; injectable for failure tests only. */
export type InstallFs = Pick<typeof fs, 'copyFileSync' | 'openSync' | 'writeSync' | 'fsyncSync' | 'renameSync'>;

/** A filesystem entry's identity: the same path can name a different entry later. */
export interface FileId {
  dev: number;
  ino: number;
}

export function fileIdOf(stats: fs.Stats): FileId {
  return { dev: stats.dev, ino: stats.ino };
}

function sameFileId(stats: fs.Stats, id: FileId): boolean {
  return stats.dev === id.dev && stats.ino === id.ino;
}

function destinationIsDirectoryError(destPath: string): ConnectorError {
  return new ConnectorError(
    `Destination is a directory, not a file: ${untrustedPath(destPath)}`,
    'DESTINATION_IS_DIRECTORY',
    'Choose a file_path that does not collide with an existing directory.',
  );
}

function isDirectory(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Install a staged PDF at its validated destination.
 *
 * Two defences, one per path component class:
 *   - Leaf: the install never writes through a pre-existing filesystem
 *     entry. Without `overwrite`, exclusive-create (COPYFILE_EXCL) fails with
 *     EEXIST on anything already at the destination — including a planted
 *     symlink. With `overwrite`, the PDF is first written to a fresh
 *     exclusive-create temp file beside the destination, then renamed over
 *     it. rename replaces the destination entry itself (a symlink there is
 *     replaced, never followed) and is atomic on one filesystem, so the
 *     existing file stays intact until the new one is complete: a failed
 *     write (disk full, permissions) or a refused rename (on Windows, a file
 *     another program holds open) leaves it untouched.
 *   - Intermediate directories: exclusive-create guards only the final
 *     component, so the parent's canonical identity (pinned at validation,
 *     before the CLI ran) is re-verified immediately before installing, and
 *     with `overwrite` again immediately before the rename and before
 *     removing a temp file after a failure. A directory swapped to a symlink
 *     during the CLI call or the copy is refused rather than followed outside
 *     the workspace. (A swap landing between a re-check and the call after it
 *     is a residual window, as with any local check-then-use race.)
 */
export function installStagedFile(target: PdfStagingTarget, overwrite: boolean, ops: InstallFs = fs): void {
  const { stagingPath, destPath } = target;
  const parent: PinnedParent = { dir: target.canonicalParentDir, id: target.canonicalParentId };
  let staged: fs.Stats;
  try {
    staged = fs.lstatSync(stagingPath);
  } catch {
    throw new ConnectorError(
      'The agent-browser CLI did not produce an output file.',
      'CLI_ERROR',
      'Retry the call, or check that a page is open in the browser session.',
    );
  }
  if (!staged.isFile()) {
    throw new ConnectorError(
      'The agent-browser CLI did not produce a regular output file.',
      'CLI_ERROR',
      'Retry the call, or check that a page is open in the browser session.',
    );
  }

  assertParentUnchanged(destPath, parent);

  if (overwrite) {
    replaceDestination(stagingPath, staged, destPath, parent, ops);
    return;
  }
  try {
    ops.copyFileSync(stagingPath, destPath, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ConnectorError(
        `Destination already exists: ${untrustedPath(destPath)}`,
        'FILE_EXISTS',
        'Pass overwrite: true to replace the existing file, or choose a different file_path.',
      );
    }
    throw err;
  }
}

interface PinnedParent {
  /** Canonical path of the approved folder. */
  dir: string;
  /** Its identity at validation. */
  id: FileId;
}

/** Whether destPath's parent still resolves to the approved folder: same canonical path, same entry. */
function parentUnchanged(destPath: string, parent: PinnedParent): boolean {
  const parentPath = path.dirname(destPath);
  return fs.realpathSync(parentPath) === parent.dir && sameFileId(fs.statSync(parentPath), parent.id);
}

/** Refuse if destPath's parent no longer resolves to the folder pinned at validation. */
function assertParentUnchanged(destPath: string, parent: PinnedParent): void {
  let unchanged: boolean;
  try {
    unchanged = parentUnchanged(destPath, parent);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConnectorError(
      `Destination directory cannot be resolved: ${untrustedPath(`${destPath} (${reason})`)}`,
      'PATH_OUTSIDE_WORKSPACE',
      'Retry the call, or choose a different file_path inside the workspace directory.',
    );
  }
  if (!unchanged) {
    throw new ConnectorError(
      `Destination directory changed while the PDF was being generated: ${untrustedPath(destPath)}`,
      'PATH_OUTSIDE_WORKSPACE',
      'Retry the call, or choose a different file_path inside the workspace directory.',
    );
  }
}

/** Whether the entry at tempPath is still the temp file this call created. */
function tempIsOurs(tempPath: string, tempId: FileId): boolean {
  try {
    const current = fs.lstatSync(tempPath);
    return current.isFile() && sameFileId(current, tempId);
  } catch {
    return false;
  }
}

/**
 * The overwrite install: write a same-directory temp file, then rename it
 * over the destination. Same directory keeps the rename on one filesystem,
 * where it is atomic. On Windows, Node's rename replaces an existing file
 * too, but fails (EPERM, EACCES or EBUSY) when another program holds the
 * destination open or it is read-only; that failure is reported, never
 * retried around or worked around by deleting the destination first.
 *
 * The temp file is created owner-only (0600) through this call's own
 * descriptor, so a failed overwrite shows the PDF to no one else, even in
 * a shared folder. Its identity is checked before the rename and before
 * removing it, so an entry put at its name is neither installed nor
 * deleted. Only once the rename succeeds does the file get the staged
 * file's mode, as 0.4.2 gave it. (Node has no directory-relative rename,
 * so a swap landing between a check and the call after it remains a
 * residual window; making one needs write access to the approved folder
 * or a folder above it.)
 */
function replaceDestination(stagingPath: string, staged: fs.Stats, destPath: string, parent: PinnedParent, ops: InstallFs): void {
  // A directory is refused before anything is written beside it. rename
  // would refuse it too, but with an errno that differs by platform.
  if (isDirectory(destPath)) {
    throw destinationIsDirectoryError(destPath);
  }

  let inFd: number;
  try {
    inFd = fs.openSync(stagingPath, 'r');
  } catch (err) {
    throw overwriteFailedError(err, destPath);
  }
  try {
    // Random name, exclusive-create ('wx' is O_CREAT|O_EXCL): the temp file
    // is always new, so nothing planted at its name is written through.
    const tempPath = path.join(path.dirname(destPath), `.browser-pdf-${randomBytes(8).toString('hex')}.tmp`);
    let outFd: number;
    try {
      outFd = ops.openSync(tempPath, 'wx', STAGING_FILE_MODE);
    } catch (err) {
      // Nothing was created, or the entry at tempPath is not ours: either
      // way there is nothing of ours to remove.
      throw overwriteFailedError(err, destPath);
    }
    try {
      const tempId = fileIdOf(fs.fstatSync(outFd));
      try {
        const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        let bytesRead: number;
        do {
          bytesRead = fs.readSync(inFd, chunk, 0, chunk.length, null);
          let written = 0;
          while (written < bytesRead) written += ops.writeSync(outFd, chunk, written, bytesRead - written);
        } while (bytesRead > 0);
        // Flush before the rename. Some filesystems (a network drive over
        // its quota) accept writes and report the failure only when the data
        // reaches the disk; this makes it fail here, while the existing file
        // is still in place, rather than after the rename.
        ops.fsyncSync(outFd);
      } catch (err) {
        removeTempFile(tempPath, tempId, destPath, parent);
        throw overwriteFailedError(err, destPath);
      }

      try {
        // The copy can take a while for a large PDF: re-verify the folder
        // and the temp file so the rename installs only this call's PDF,
        // only in the folder that was approved.
        assertParentUnchanged(destPath, parent);
        if (!tempIsOurs(tempPath, tempId)) {
          throw new Error('the temporary file was replaced while the PDF was being written');
        }
      } catch (err) {
        removeTempFile(tempPath, tempId, destPath, parent);
        if (err instanceof ConnectorError) throw err;
        throw overwriteFailedError(err, destPath);
      }

      try {
        ops.renameSync(tempPath, destPath);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (renameTookEffect(destPath, tempId, parent)) {
          // A network filesystem can carry out a rename and still report it
          // failed (an NFS server restarting before it replies). The new PDF
          // is in place, so the call succeeded; say what was reported.
          console.error(`[browser-automation] Saving the PDF reported an error, but the new PDF is in place: ${untrustedPath(`${destPath} (${reason})`)}`);
        } else {
          removeTempFile(tempPath, tempId, destPath, parent);
          const code = (err as NodeJS.ErrnoException).code;
          // A directory that appeared after the check above (EISDIR on Linux
          // and macOS; EPERM or EACCES on Windows).
          if (code === 'EISDIR' || ((code === 'EPERM' || code === 'EACCES') && isDirectory(destPath))) {
            throw destinationIsDirectoryError(destPath);
          }
          throw overwriteFailedError(err, destPath);
        }
      }

      // Installed. Give it the staged file's mode through the same
      // descriptor, as the copy in 0.4.2 did.
      try {
        fs.fchmodSync(outFd, staged.mode & 0o777);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`[browser-automation] The PDF was saved but kept owner-only permissions: ${untrustedPath(`${destPath} (${reason})`)}`);
      }
    } finally {
      fs.closeSync(outFd);
    }
  } finally {
    fs.closeSync(inFd);
  }
}

/**
 * After a rename reported an error: true when the folder is still the
 * approved one and the entry at the destination is the temp file this call
 * wrote, so the rename did take effect.
 */
function renameTookEffect(destPath: string, tempId: FileId, parent: PinnedParent): boolean {
  try {
    if (!parentUnchanged(destPath, parent)) return false;
    const current = fs.lstatSync(destPath);
    return current.isFile() && sameFileId(current, tempId);
  } catch {
    return false;
  }
}

function overwriteFailedError(err: unknown, destPath: string): ConnectorError {
  const reason = err instanceof Error ? err.message : String(err);
  return new ConnectorError(
    `Could not save the PDF; any existing file at this path was left unchanged: ${untrustedPath(`${destPath} (${reason})`)}`,
    'OVERWRITE_FAILED',
    'Any existing file was left unchanged. If another program has it open, close it; check that the disk has free space and that the file and its folder are writable; then retry, or choose a different file_path.',
  );
}

/**
 * Best-effort removal of the overwrite temp file after a failure. It is
 * removed only while the folder is still the approved one and the entry at
 * its name is still the file this call created. If it is already gone, there
 * is nothing to do. If it is left behind, or cannot be checked, that is said
 * on stderr; the original error is still the one reported.
 */
function removeTempFile(tempPath: string, tempId: FileId, destPath: string, parent: PinnedParent): void {
  let unchanged = false;
  try {
    unchanged = parentUnchanged(destPath, parent);
  } catch {
    unchanged = false;
  }
  if (!unchanged) {
    reportTempLeftBehind(tempPath, 'its folder moved or changed, so it was not removed');
    return;
  }
  let current: fs.Stats;
  try {
    current = fs.lstatSync(tempPath);
  } catch (err) {
    // Only an entry known to be gone is a quiet exit.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    reportTempLeftBehind(tempPath, `it could not be checked (${err instanceof Error ? err.message : String(err)}), so it was not removed`);
    return;
  }
  if (!(current.isFile() && sameFileId(current, tempId))) {
    reportTempLeftBehind(tempPath, 'another entry took its name, so it was not removed');
    return;
  }
  try {
    fs.unlinkSync(tempPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    reportTempLeftBehind(tempPath, err instanceof Error ? err.message : String(err));
  }
}

function reportTempLeftBehind(tempPath: string, reason: string): void {
  console.error(`[browser-automation] A temporary file from a failed PDF overwrite was left behind: ${untrustedPath(`${tempPath} (${reason})`)}`);
}
