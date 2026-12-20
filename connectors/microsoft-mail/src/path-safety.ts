import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { centralReadPath, type FileReadContext } from './file-read-context.js';

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function sanitizeAttachmentFilename(name: string): string {
  return path.posix.basename(name.replace(/\\/g, '/'))
    .replace(/[\x00-\x1f\x7f]/g, '').trim().replace(/^\.+/, '').trim() || 'attachment';
}

export function readWorkspaceAttachment(
  inputPath: string,
  maxBytes: number,
  context: FileReadContext,
  index: number,
  sizeError: string,
): Buffer {
  const allowed = centralReadPath(context, inputPath, ['attachments', index, 'path']);
  const root = allowed === undefined
    ? fs.realpathSync(process.env.MCP_WORKSPACE_PATH?.trim() || os.tmpdir())
    : undefined;
  const expanded = inputPath === '~' || /^~[/\\]/.test(inputPath)
    ? path.join(os.homedir(), inputPath.slice(1))
    : inputPath;
  const label = `Attachment ${index + 1}`;
  let canonical: string;
  try {
    canonical = allowed ?? fs.realpathSync(path.resolve(expanded));
  } catch {
    throw new Error(`${label} could not be resolved. Provide a path to an existing file in the workspace.`);
  }
  if (root !== undefined && !isInsideRoot(root, canonical)) {
    throw new Error(`${label} is outside the workspace. Choose a file inside the workspace.`);
  }

  // Open once. Nonblocking mode prevents a swapped FIFO from blocking before fstat.
  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file. Choose a file instead of a folder or device.`);
    if (stat.size > maxBytes) throw new Error(`${label}: ${sizeError}`);

    const real = fs.realpathSync(canonical);
    if ((allowed !== undefined && real !== allowed) ||
        (root !== undefined && !isInsideRoot(root, real))) {
      throw new Error(`${label} changed during validation. Select the file again before retrying.`);
    }
    const current = fs.statSync(real);
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error(`${label} changed during validation. Select the file again before retrying.`);
    }

    // Read through the verified descriptor with a fixed bound, even if the file grows.
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error(`${label} changed size while being read. Use a completed file and retry.`);
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}
