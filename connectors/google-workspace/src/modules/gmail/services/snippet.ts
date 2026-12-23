const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

/**
 * Gmail returns a message's snippet HTML-escaped ("We&#39;re", "Q&amp;A") even though it is plain
 * text, so every reader (the AI, an app's table) would otherwise see the escapes. Decodes the
 * escapes Gmail emits; anything else is left as written.
 */
export function plainGmailSnippet(snippet: string | null | undefined): string | undefined {
  if (!snippet) return undefined;
  return snippet.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name.toLowerCase()] ?? match;
    const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
