import { randomUUID } from 'node:crypto';
import { inlineImageType, rewriteInlineImages } from './inline-images.js';

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]/g, '');
}

function sanitizeFilename(filename: string): string {
  return filename
    .replace(/[\r\n]/g, '')
    .replace(/"/g, '\\"');
}

/**
 * Wraps a base64 string to 76-character lines per RFC 2045 §6.8.
 */
function wrapBase64(base64: string): string {
  return base64.replace(/(.{76})/g, '$1\r\n');
}

/**
 * RFC 2047 encode a header value if it contains non-ASCII characters.
 * Uses base64 encoding: =?UTF-8?B?<base64>?=
 * Returns the value unchanged if it's pure ASCII.
 */
function encodeHeaderIfNeeded(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf-8').toString('base64')}?=`;
}

export interface MimeMessageParams {
  to: string[];
  subject: string;
  body: string;
  cc?: string[];
  bcc?: string[];
  isHtml?: boolean;
  inReplyTo?: string;
  references?: string[];
  attachments?: MimeAttachment[];
}

export interface MimeAttachment {
  filename: string;
  mimeType: string;
  content: string; // base64-encoded
  contentId?: string; // caller's short reference
}

function attachmentPart(boundary: string, attachment: MimeAttachment, escapeBackslashes: boolean, cid?: string): string {
  const filename = sanitizeFilename(escapeBackslashes ? attachment.filename.replace(/\\/g, '\\\\') : attachment.filename);
  return [
    `--${boundary}\r\n`,
    `Content-Type: ${sanitizeHeaderValue(attachment.mimeType)}\r\n`,
    'Content-Transfer-Encoding: base64\r\n',
    cid ? `Content-ID: <${cid}>\r\n` : '',
    `Content-Disposition: ${cid ? 'inline' : 'attachment'}; filename="${filename}"\r\n\r\n`,
    wrapBase64(attachment.content),
    '\r\n',
  ].join('');
}

/**
 * Builds an RFC 2822–compliant MIME message and returns it as a
 * base64url-encoded string ready for the Gmail API `raw` field.
 *
 * Fixes applied vs. previous hand-rolled construction:
 * - Body uses `Content-Transfer-Encoding: base64` so UTF-8 is safe
 * - Attachment base64 is line-wrapped to 76 chars (RFC 2045)
 * - Boundary uses crypto.randomUUID() for reliable uniqueness
 */
export function buildMimeMessage(params: MimeMessageParams): string {
  const {
    to,
    subject,
    body,
    cc = [],
    bcc = [],
    isHtml = false,
    inReplyTo,
    references,
    attachments = [],
  } = params;

  const boundary = `boundary_${randomUUID()}`;
  const bodyContentType = isHtml ? 'text/html' : 'text/plain';
  const inline = attachments.filter(a => a.contentId !== undefined);
  const ordinary = attachments.filter(a => a.contentId === undefined);
  const rewritten = rewriteInlineImages(body, isHtml, inline.map(a => a.contentId!));
  const nestedRelated = inline.length > 0 && ordinary.length > 0;
  const bodyBoundary = nestedRelated ? `boundary_${randomUUID()}` : boundary;
  const relatedContentType = `Content-Type: multipart/related; type="text/html"; boundary="${bodyBoundary}"\r\n`;

  const sanitizedTo = to.map(sanitizeHeaderValue).join(', ');
  const sanitizedSubject = sanitizeHeaderValue(subject);

  const headerParts = [
    'MIME-Version: 1.0\r\n',
    inline.length > 0 && !nestedRelated
      ? relatedContentType
      : `Content-Type: multipart/mixed; boundary="${boundary}"\r\n`,
    `To: ${sanitizedTo}\r\n`,
  ];

  if (cc.length > 0) {
    headerParts.push(`Cc: ${cc.map(sanitizeHeaderValue).join(', ')}\r\n`);
  }
  if (bcc.length > 0) {
    headerParts.push(`Bcc: ${bcc.map(sanitizeHeaderValue).join(', ')}\r\n`);
  }

  headerParts.push(`Subject: ${encodeHeaderIfNeeded(sanitizedSubject)}\r\n`);

  if (inReplyTo) {
    headerParts.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}\r\n`);
  }
  if (references?.length) {
    headerParts.push(`References: ${references.map(sanitizeHeaderValue).join(' ')}\r\n`);
  }

  // Base64-encode the body so non-ASCII (UTF-8) content is safely transported
  const encodedBody = Buffer.from(rewritten.body, 'utf-8').toString('base64');

  const messageParts = [
    ...headerParts,
    '\r\n',
    ...(nestedRelated ? [`--${boundary}\r\n`, relatedContentType, '\r\n'] : []),
    `--${bodyBoundary}\r\n`,
    `Content-Type: ${bodyContentType}; charset="UTF-8"\r\n`,
    'Content-Transfer-Encoding: base64\r\n\r\n',
    wrapBase64(encodedBody),
    '\r\n',
  ];

  for (const attachment of inline) {
    const reference = attachment.contentId!;
    const input = attachment.content.replace(/\s/g, '');
    const bytes = Buffer.from(input, 'base64');
    const content = bytes.toString('base64');
    if (input !== content && input !== content.replace(/=+$/, '')) {
      throw new Error(`Supply valid base64 in content for content_id "${reference}", or provide the image path.`);
    }
    const mimeType = inlineImageType(bytes, reference);
    messageParts.push(attachmentPart(bodyBoundary, { ...attachment, mimeType, content }, true, rewritten.contentIds.get(reference)!));
  }
  if (nestedRelated) messageParts.push(`--${bodyBoundary}--\r\n`);

  for (const attachment of ordinary) {
    messageParts.push(attachmentPart(boundary, attachment, nestedRelated));
  }

  messageParts.push(`--${boundary}--`);

  const fullMessage = messageParts.join('');
  return Buffer.from(fullMessage)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
