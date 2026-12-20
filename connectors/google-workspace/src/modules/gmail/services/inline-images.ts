import { randomUUID } from 'node:crypto';

// Scan complete tags so comments, raw text and quoted attributes cannot masquerade as images.
const HTML_TAG = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<\/?[a-z][a-z0-9:-]*(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const HTML_ATTRIBUTE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export function rewriteInlineImages(
  body: string,
  isHtml: boolean,
  references: Iterable<string>,
): { body: string; contentIds: Map<string, string> } {
  const contentIds = new Map<string, string>();
  for (const reference of references) {
    if (!reference || reference.length > 64 || /[^A-Za-z0-9._-]/.test(reference)) {
      throw new Error('Use 1–64 letters, digits, dots, underscores or hyphens for content_id.');
    }
    if (!isHtml) throw new Error('Set is_html to true and put the inline image reference in the HTML body.');
    if (contentIds.has(reference)) {
      throw new Error(`Use a different content_id for each inline attachment. "${reference}" is repeated.`);
    }
    // A MIME message-ID local part cannot start with a dot or contain empty dot-separated atoms.
    const localPart = reference.replace(/^\.+|\.+$|\.{2,}/g, '_');
    contentIds.set(reference, `${localPart}.${randomUUID()}@inline.invalid`);
  }

  if (!isHtml) return { body, contentIds };

  const used = new Set<string>();
  const rewritten = /cid:/i.test(body) ? body.replace(HTML_TAG, (tag) => {
    if (!/^<img(?=[\s/>])/i.test(tag)) return tag;
    for (const attr of tag.slice(4, -1).matchAll(HTML_ATTRIBUTE)) {
      if (attr[1].toLowerCase() !== 'src') continue;
      const value = attr[2] ?? attr[3] ?? attr[4];
      if (!value || !/^cid:/i.test(value)) break;
      const reference = value.slice(4);
      const contentId = contentIds.get(reference);
      if (!contentId) {
        const displayedSrc = value.length > 64 ? `${value.slice(0, 63)}…` : value;
        throw new Error(
          `No inline image attachment matches ${JSON.stringify(displayedSrc)}. Add an attachment with a matching content_id. ` +
          'You can change the image src to a short reference such as cid:chart and use chart as its content_id, or remove the image.',
        );
      }
      used.add(reference);
      const start = 4 + attr.index + attr[0].indexOf(value, attr[1].length);
      return tag.slice(0, start) + `cid:${contentId}` + tag.slice(start + value.length);
    }
    return tag;
  }) : body;

  for (const reference of contentIds.keys()) {
    if (!used.has(reference)) {
      throw new Error(`Add <img src="cid:${reference}"> to the HTML body or remove content_id "${reference}" from the attachment.`);
    }
  }
  return { body: rewritten, contentIds };
}

export function inlineImageType(bytes: Buffer, reference: string): string {
  const signature = bytes.subarray(0, 12).toString('hex');
  if (signature.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (signature.startsWith('ffd8ff')) return 'image/jpeg';
  if (/^474946383[79]61/.test(signature)) return 'image/gif';
  if (/^52494646[0-9a-f]{8}57454250/.test(signature)) return 'image/webp';
  throw new Error(`Use a PNG, JPEG, GIF or WebP image for content_id "${reference}", or remove content_id to attach the file normally.`);
}
