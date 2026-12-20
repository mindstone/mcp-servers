import { randomUUID } from 'node:crypto';
import type { FileReadContext } from './file-read-context.js';
import { readWorkspaceAttachment, sanitizeAttachmentFilename } from './path-safety.js';

const MAX_FILE_BYTES = 3_000_000 - 1;
// Bound serialized Graph requests and the attachments staged for one draft edit.
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const SIZE_ERROR = 'The email or its attachments are too large for one call. Use smaller or fewer files and shorten the body if needed. Add more files to a saved draft with further update_draft calls.';

export interface OutgoingAttachments {
  attachments?: { path: string; filename?: string; content_id?: string }[];
  fileReads?: FileReadContext;
}

const FILE_ATTACHMENT = '#microsoft.graph.fileAttachment';
interface FileAttachment {
  '@odata.type': typeof FILE_ATTACHMENT;
  name: string;
  contentType?: string;
  contentBytes: string;
  isInline?: true;
  contentId?: string;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export async function withAttachmentSizeError<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if ((error as { statusCode?: number })?.statusCode === 413) throw new Error(SIZE_ERROR);
    throw error;
  }
}

const CID_ENTITIES = new Map([
  ['colon', ':'], ['commat', '@'], ['period', '.'], ['lowbar', '_'], ['UnderBar', '_'],
  ['plus', '+'], ['sol', '/'], ['equals', '='], ['percnt', '%'], ['amp', '&'],
]);

function normalizeSource(value: string): string {
  return value.replace(/&#(?:x([\da-f]+)|(\d+));?|&([a-z]+);/gi, (entity, hex, decimal, name) => {
    if (name) return CID_ENTITIES.get(name) ?? entity;
    const point = hex ? parseInt(hex, 16) : Number(decimal);
    return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  }).trim();
}

function imageReferences(html: string): { start: number; end: number; id: string }[] {
  const references = [];
  // Consume comments, raw-text elements, and whole tags so markup inside them
  // cannot masquerade as an image. Keep the value offsets to preserve the HTML.
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<([a-z][^\s/<>"']*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for (const tag of html.matchAll(tags)) {
    if (tag[2]?.toLowerCase() !== 'img') continue;
    const attributes = /([^\s=/<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const attr of tag[0].slice(4, -1).matchAll(attributes)) {
      if (attr[1].toLowerCase() !== 'src') continue;
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      const source = normalizeSource(value);
      if (/^cid:/i.test(source)) {
        const end = tag.index + 4 + attr.index + attr[0].length - (attr[4] === undefined ? 1 : 0);
        const id = source.slice(4);
        references.push({ start: end - value.length, end, id });
      }
      break;
    }
  }
  return references;
}

export function unreferencedImageIds(oldBody: string, newBody: string, existingIds: ReadonlySet<string>): Set<string> {
  // HTML and URLs can spell punctuation and line breaks many ways. Compare letters and digits
  // only, so an unusual spelling keeps the file.
  const letters = (text: string) => text.replace(/[^a-z\d]/gi, '').toLowerCase();
  const plain = normalizeSource(newBody).replace(/&[a-z\d]+;|[^a-z\d%]/gi, '');
  const decoded = plain.replace(/(?:%[\da-f]{2})+/gi, decodeCid);
  const newBodies = [newBody, plain, decoded].map(letters);
  const unreferenced = new Set<string>();
  for (const { id } of imageReferences(oldBody)) {
    const existing = existingIds.has(id) ? id : decodeCid(id);
    if (existingIds.has(existing) && !newBodies.some((text) => text.includes(letters(existing)))) {
      unreferenced.add(existing);
    }
  }
  return unreferenced;
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

export function prepareOutgoing(
  body: string | undefined,
  args: OutgoingAttachments,
  requestBytes: number,
  existingIds: ReadonlySet<string> = new Set(),
) {
  const files = args.attachments ?? [];
  const wireIds = new Map<string, string>();
  files.forEach(({ content_id }, index) => {
    if (content_id === undefined) return;
    if (!content_id || content_id.length > 64 || /[^A-Za-z0-9._-]/.test(content_id)) {
      throw new Error(`Attachment ${index + 1} needs a content_id of 1–64 letters, digits, dots, underscores or hyphens.`);
    }
    if (wireIds.has(content_id)) throw new Error(`Use a different content_id for attachment ${index + 1}. Each must be unique.`);
    if (!body?.includes('<')) throw new Error('Provide an HTML body with an <img src="cid:…"> for each inline attachment, or remove content_id.');
    // A MIME message-ID local part cannot start with a dot or contain empty dot-separated atoms.
    const localPart = content_id.replace(/^\.+|\.+$|\.{2,}/g, '_');
    wireIds.set(content_id, `${localPart}.${randomUUID()}@inline.invalid`);
  });

  const usedNewIds = new Set<string>();
  const rewritten = [];
  let last = 0;
  for (const ref of imageReferences(body ?? '')) {
    if (wireIds.has(ref.id)) {
      usedNewIds.add(ref.id);
      rewritten.push(body!.slice(last, ref.start), `cid:${wireIds.get(ref.id)}`);
      last = ref.end;
      continue;
    }
    // Existing Outlook CIDs can contain `@` and can be URI-escaped in HTML.
    const existing = existingIds.has(ref.id) ? ref.id : decodeCid(ref.id);
    if (!existingIds.has(existing)) {
      const source = `cid:${ref.id}`;
      const displayedSrc = source.length > 64 ? `${source.slice(0, 63)}…` : source;
      throw new Error(
        `No inline image attachment matches ${JSON.stringify(displayedSrc)}. Add an attachment with a matching content_id. ` +
        'You can change the image src to a short reference such as cid:chart and use chart as its content_id, or remove the image.',
      );
    }
  }
  for (const id of wireIds.keys()) {
    if (!usedNewIds.has(id)) throw new Error(`Place <img src="cid:${id}"> in the HTML body or remove that attachment's content_id.`);
  }

  const content = last > 0 ? rewritten.join('') + body!.slice(last) : body;
  let remaining = MAX_REQUEST_BYTES - requestBytes;
  if (content !== body) remaining -= jsonBytes(content) - jsonBytes(body);
  const attachments = files.map((file, index): FileAttachment => {
    if (!args.fileReads) throw new Error('File attachments require a file-read context.');
    const contentId = file.content_id === undefined ? undefined : wireIds.get(file.content_id);
    const attachment: FileAttachment = {
      '@odata.type': FILE_ATTACHMENT,
      name: sanitizeAttachmentFilename(file.filename ?? file.path),
      contentBytes: '',
      ...(contentId && { contentType: 'image/jpeg', isInline: true, contentId }),
    };
    remaining -= jsonBytes(attachment) + (index > 0 ? 1 : 0);
    if (remaining < 0) throw new Error(SIZE_ERROR);
    const remainingFileBytes = Math.floor(remaining / 4) * 3;
    const bytes = readWorkspaceAttachment(
      file.path, Math.min(MAX_FILE_BYTES, remainingFileBytes), args.fileReads, index,
      remainingFileBytes < MAX_FILE_BYTES ? SIZE_ERROR : 'Use a file under 3 MB.',
    );
    if (contentId) {
      const type = imageType(bytes);
      if (!type) throw new Error(`Attachment ${index + 1} is inline. Use a PNG, JPEG, GIF or WebP image, or remove content_id.`);
      attachment.contentType = type;
    }
    attachment.contentBytes = bytes.toString('base64');
    remaining -= attachment.contentBytes.length;
    return attachment;
  });
  return { body: content, attachments };
}

function decodeCid(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}
