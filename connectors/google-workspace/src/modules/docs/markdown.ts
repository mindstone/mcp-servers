/**
 * Turns markdown text into the Google Docs requests that write it with real formatting.
 *
 * The create, append and replace tools take text that models write as markdown. Inserted as it
 * stands, a reader sees "## Plan" and "**due Friday**" in the document. This writes the text
 * without the markers and styles it instead: headings, bulleted and numbered lists (nested by
 * indent), quotes, code, bold, italic, strikethrough and links. Anything else (tables, images)
 * stays as the text it was written as, and so do web addresses and file paths.
 *
 * Index arithmetic is in UTF-16 code units, which is what both JavaScript strings and the Docs
 * API count.
 */
import type { docs_v1 } from 'googleapis';
import { ALL_TEXT_KEYS, normalizeInsertText } from './tabs.js';
import logger from '../../utils/logger.js';

const MONOSPACE_FONT = 'Courier New';
const LINK_COLOR = { color: { rgbColor: { red: 0.0667, green: 0.3333, blue: 0.8 } } };
const QUOTE_INDENT_PT = 36;
const NO_INDENT = { magnitude: 0, unit: 'PT' };

type InlineStyle = 'bold' | 'italic' | 'strike' | 'code' | 'link';

interface Span {
  start: number;
  end: number;
  style: InlineStyle;
  url?: string;
}

interface Inline {
  text: string;
  spans: Span[];
}

type ListKind = 'bullet' | 'number';

interface Paragraph {
  text: string;
  spans: Span[];
  heading?: number;
  list?: { kind: ListKind; level: number };
  quote?: boolean;
  code?: boolean;
}

export interface MarkdownInsertOptions {
  /** Where the text goes: 1 for an empty body, the body's end index for an append. */
  index: number;
  tabId?: string;
  /**
   * The text lands at the end of an existing paragraph (an append). Its first line then
   * continues that paragraph and keeps its style, unless it is a heading, list item, quote or
   * code, which start a paragraph of their own.
   */
  continuesParagraph?: boolean;
}

// The blanks after a heading or list marker are matched once, never given back: a line whose
// rest can't match (it holds a line separator) then fails at once rather than after retrying
// every split of a long run of blanks.
const HEADING_RE = /^ {0,3}(#{1,6})(?=([ \t]+))\2(.*)$/;
const EMPTY_HEADING_RE = /^ {0,3}(#{1,6})[ \t]*$/;
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BULLET_RE = /^([ \t]*)[-*+](?=([ \t]+))\2(.*)$/;
const NUMBER_RE = /^([ \t]*)\d{1,9}[.)](?=([ \t]+))\2(.*)$/;
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * A heading's text without its optional closing hashes ("## Plan ##") and trailing blanks. Done
 * by index rather than a regular expression, which would recheck a long run of blanks from each
 * of its characters.
 */
function headingText(rest: string): string {
  const isBlank = (k: number) => rest[k] === ' ' || rest[k] === '\t';
  let end = rest.length;
  while (end > 0 && isBlank(end - 1)) end -= 1;
  let hashes = end;
  while (hashes > 0 && rest[hashes - 1] === '#') hashes -= 1;
  if (hashes < end && hashes > 0 && isBlank(hashes - 1)) {
    end = hashes;
    while (end > 0 && isBlank(end - 1)) end -= 1;
  }
  return rest.slice(0, end);
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) width += ch === '\t' ? 4 : 1;
  return width;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

function isSpace(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  const code = ch.charCodeAt(0);
  // Most characters are plain ASCII, checked here without a regex: space, tab and line ends.
  if (code < 0x80) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return /\s/.test(ch);
}

/**
 * The scanning one document may do, shared by every forward search and nested parse in it: a
 * backstop for text built to defeat what `Line` remembers. Past it, the rest of the text is
 * written as it stands, markers included, as it was before markdown was formatted.
 */
interface Scan {
  steps: number;
}

const SCAN_STEPS_PER_CHAR = 64;
const SCAN_STEPS_BASE = 2_000_000;

/** How deep emphasis and links may nest inside each other; deeper markers stay as text. */
const MAX_NESTING = 16;

function newScan(length: number): Scan {
  return { steps: SCAN_STEPS_PER_CHAR * length + SCAN_STEPS_BASE };
}

/** Spend `cost` steps; false once the document's scanning is used up. */
function spend(scan: Scan, cost: number): boolean {
  const before = scan.steps;
  scan.steps -= cost;
  if (before >= 0 && scan.steps < 0) {
    logger.warn('Docs markdown: the text used up its formatting work; the rest is written as plain text');
  }
  return scan.steps >= 0;
}

interface LinkMatch {
  label: string;
  url: string;
  end: number;
}

/**
 * One piece of inline text being parsed, and what its searches have learned about it. Finding
 * where a marker closes means looking ahead, and text full of markers that never close would
 * otherwise send each of them through the rest of the paragraph again. So a search records what
 * it found for the ones after it: where each construct ends, which link brackets and emphasis
 * runs never close, and from where no code span of a given length can close.
 */
interface Line {
  source: string;
  scan: Scan;
  depth: number;
  /** End (exclusive) of the construct starting at each position looked at; -1 for none, 0 not yet looked at. */
  constructs: Int32Array;
  /** The link starting at each "[" looked at; null for none. */
  links: Map<number, LinkMatch | null>;
  /** 1 at each character of an emphasis run that no closer after it can close. */
  unclosed: Uint8Array;
  /** End (exclusive) of the marker run at each position counted so far; 0 where not yet counted. */
  runEnds: Int32Array;
  /** For each backtick run length, the position from which no run of that length closes. */
  codeUnclosedFrom: Map<number, number>;
  /** The runs a closer search has opened and not yet closed, kept between searches to save allocating. */
  open: { count: number[]; at: number[]; end: number[]; touched: boolean[] };
}

/**
 * End (exclusive) of the run of the character at `i` ("***", "``"). Each position is counted
 * once, so asking from every character of a long run costs no more than the run itself.
 */
function runEnd(line: Line, i: number): number {
  const { source, runEnds } = line;
  if (runEnds[i] > i) return runEnds[i];
  const ch = source[i];
  let end = i;
  while (source[end] === ch && !(runEnds[end] > end)) end += 1;
  if (source[end] === ch) end = runEnds[end];
  spend(line.scan, end - i);
  runEnds.fill(end, i, end);
  return end;
}

/** An underscore next to one of these is part of a name or path, not emphasis. */
function bindsUnderscore(ch: string | undefined): boolean {
  return isWordChar(ch) || ch === '/' || ch === '\\';
}

/**
 * A web address, Windows path or network path, which is written exactly as it stands: its
 * underscores, stars and backslashes are part of the address, not markdown. Closing punctuation
 * and markers at its end belong to the sentence around it ("see https://example.com/a.").
 */
const LITERAL_TOKEN_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z]:\\|\\\\[^\s\\])[^\s<>"]*/iy;
const TOKEN_TRAILING = new Set("*~.,;:!?'".split(''));
const TOKEN_BOUNDARY_RE = /[\s("'[<*_~]/;

/** End (exclusive) of the literal token starting at `start`, or -1 when none starts there. */
function literalTokenEnd(line: Line, start: number): number {
  const { source } = line;
  if (start > 0 && !TOKEN_BOUNDARY_RE.test(source[start - 1])) return -1;
  LITERAL_TOKEN_RE.lastIndex = start;
  const match = LITERAL_TOKEN_RE.exec(source);
  if (!match) return -1;
  spend(line.scan, match[0].length);
  // Counted once and trimmed by index: a token can be as long as the paragraph.
  let end = start + match[0].length;
  while (end > start && TOKEN_TRAILING.has(source[end - 1])) end -= 1;
  let opens = 0;
  let closes = 0;
  for (let k = start; k < end; k++) {
    if (source[k] === '(') opens += 1;
    else if (source[k] === ')') closes += 1;
  }
  // A closing bracket the token never opened closes the sentence's bracket, not the token.
  while (end > start && source[end - 1] === ')' && opens < closes) {
    end -= 1;
    closes -= 1;
  }
  return end > start ? end : -1;
}

const AUTOLINK_RE = /<((?:https?|mailto):[^\s<>]+)>/y;

/** The `<address>` autolink starting at `start`, if there is one. */
function autolinkAt(line: Line, start: number): RegExpExecArray | null {
  AUTOLINK_RE.lastIndex = start;
  const match = AUTOLINK_RE.exec(line.source);
  if (match) spend(line.scan, match[0].length);
  return match;
}

/**
 * End (exclusive) of the inline construct starting at `start` whose own characters are not
 * markdown around it (code, links, images, autolinks, addresses), or -1 when none starts there.
 */
function constructEnd(line: Line, start: number): number {
  const known = line.constructs[start];
  if (known !== 0) return known;
  const end = findConstructEnd(line, start);
  line.constructs[start] = end;
  return end;
}

function findConstructEnd(line: Line, start: number): number {
  const { source } = line;
  const ch = source[start];
  if (ch === '`') return findCodeClose(line, start);
  if (ch === '[') return matchLink(line, start)?.end ?? -1;
  if (ch === '!' && source[start + 1] === '[') return matchLink(line, start + 1)?.end ?? -1;
  if (ch === '<') {
    const auto = autolinkAt(line, start);
    if (auto) return start + auto[0].length;
  }
  return literalTokenEnd(line, start);
}

const ESCAPABLE = new Set('\\`*_{}[]()#+-.!|~>'.split(''));

/**
 * Find the closing delimiter for an emphasis run opened at `from`. Runs of the same character in
 * between open and close their own nested emphasis ("*a **b** c*"), so they are paired off first;
 * a run that closes more than they opened ends ours ("**a *b***"). A closer must follow a
 * non-space character; an underscore run must not touch a letter, digit or path separator on its
 * outer side, so snake_case_names and /tmp/_archive_/ stay as they are.
 *
 * When the search reaches the end without closing, a run it opened that nothing ever closed
 * can't be closed by a search from any of its characters either, so those runs are recorded in
 * `line.unclosed`.
 */
function findCloser(line: Line, delim: string, from: number): number {
  const { source, scan } = line;
  const ch = delim[0];
  const open = line.open;
  let depth = 0;
  let i = from;
  while (i < source.length) {
    if (!spend(scan, 1)) return -1;
    const c = source[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    const construct = constructEnd(line, i);
    if (construct !== -1) {
      i = construct;
      continue;
    }
    if (c !== ch) {
      i += 1;
      continue;
    }
    const end = runEnd(line, i);
    const run = end - i;
    const before = source[i - 1];
    const after = source[i + run];
    const canClose = i > from && !isSpace(before) && !(ch === '_' && bindsUnderscore(after));
    const canOpen = !isSpace(after) && !(ch === '_' && i > from && bindsUnderscore(before));
    let left = run;
    if (canClose) {
      while (left > 0 && depth > 0) {
        const top = depth - 1;
        open.touched[top] = true;
        if (open.count[top] > left) {
          open.count[top] -= left;
          left = 0;
        } else {
          left -= open.count[top];
          depth -= 1;
        }
      }
      // A run with markers to spare closes ours and leaves the rest as text ("**bold***"),
      // unless it could open emphasis of its own.
      if (depth === 0 && (left === delim.length || (left > delim.length && !canOpen))) return i + run - left;
    }
    if (left > 0 && canOpen) {
      open.count[depth] = left;
      open.at[depth] = i;
      open.end[depth] = end;
      open.touched[depth] = false;
      depth += 1;
    }
    i = end;
  }
  // A search from anywhere in such a run would pair off the same runs after it and run out the
  // same way.
  for (let k = 0; k < depth; k++) {
    if (!open.touched[k] && !line.unclosed[open.at[k]]) line.unclosed.fill(1, open.at[k], open.end[k]);
  }
  return -1;
}

/** End (exclusive) of the inline code span opening at `start`, or -1 when it never closes. */
function findCodeClose(line: Line, start: number): number {
  const { source, scan } = line;
  const run = runEnd(line, start) - start;
  // No closing run of this length after an earlier opener means none after this one either.
  const unclosedFrom = line.codeUnclosedFrom.get(run);
  if (unclosedFrom !== undefined && start >= unclosedFrom) return -1;
  const fence = '`'.repeat(run);
  let i = start + run;
  while (i < source.length) {
    const at = source.indexOf(fence, i);
    if (at === -1) break;
    if (!spend(scan, at - i + 1)) return -1;
    const len = runEnd(line, at) - at;
    if (len === run) return at + run;
    i = at + len;
  }
  spend(scan, source.length - i + 1);
  line.codeUnclosedFrom.set(run, Math.min(start, unclosedFrom ?? start));
  return -1;
}

/** Strip inline markdown from one paragraph's text, recording the styles it asked for. */
export function parseInline(source: string, scan: Scan = newScan(source.length), depth = 0): Inline {
  const line: Line = {
    source,
    scan,
    depth,
    constructs: new Int32Array(source.length),
    links: new Map(),
    unclosed: new Uint8Array(source.length),
    runEnds: new Int32Array(source.length),
    codeUnclosedFrom: new Map(),
    open: { count: [], at: [], end: [], touched: [] },
  };
  let text = '';
  const spans: Span[] = [];

  const appendNested = (inner: Inline, style: InlineStyle, url?: string) => {
    const start = text.length;
    spend(scan, inner.spans.length);
    for (const span of inner.spans) {
      spans.push({ ...span, start: span.start + start, end: span.end + start });
    }
    text += inner.text;
    if (text.length > start) spans.push({ start, end: text.length, style, ...(url ? { url } : {}) });
  };

  const nests = depth < MAX_NESTING;
  let i = 0;
  while (i < source.length) {
    if (!spend(scan, 1)) {
      text += source.slice(i);
      break;
    }
    const ch = source[i];

    const literal = literalTokenEnd(line, i);
    if (literal !== -1) {
      text += source.slice(i, literal);
      i = literal;
      continue;
    }

    if (ch === '\\' && ESCAPABLE.has(source[i + 1] ?? '')) {
      text += source[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      const close = findCodeClose(line, i);
      if (close !== -1) {
        const run = runEnd(line, i) - i;
        let inner = source.slice(i + run, close - run);
        if (inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ')) inner = inner.slice(1, -1);
        appendNested({ text: inner, spans: [] }, 'code');
        i = close;
        continue;
      }
    }

    if (ch === '!' && source[i + 1] === '[') {
      // An image can't be placed from here, so it stays as the markdown it was written as.
      const image = matchLink(line, i + 1);
      if (image) {
        text += source.slice(i, image.end);
        i = image.end;
        continue;
      }
    }

    if (ch === '[' && nests) {
      const link = matchLink(line, i);
      // Google refuses a link it can't open, and one refused request fails the whole write, so
      // anything but a web or mail address stays as the text it was written as.
      if (link && /^(?:https?:\/\/|mailto:)/i.test(link.url)) {
        spend(scan, link.label.length);
        appendNested(parseInline(link.label, scan, depth + 1), 'link', link.url);
        i = link.end;
        continue;
      }
    }

    if (ch === '<') {
      const auto = autolinkAt(line, i);
      if (auto) {
        appendNested({ text: auto[1].replace(/^mailto:/, ''), spans: [] }, 'link', auto[1]);
        i += auto[0].length;
        continue;
      }
    }

    if ((ch === '*' || ch === '_' || ch === '~') && line.unclosed[i]) {
      const end = runEnd(line, i);
      text += source.slice(i, end);
      i = end;
      continue;
    }

    if ((ch === '*' || ch === '_' || ch === '~') && nests) {
      const emphasis = matchEmphasis(line, i);
      if (emphasis) {
        spend(scan, emphasis.innerEnd - emphasis.innerStart);
        const inner = parseInline(source.slice(emphasis.innerStart, emphasis.innerEnd), scan, depth + 1);
        if (emphasis.styles.length === 2) {
          const start = text.length;
          appendNested(inner, emphasis.styles[0]);
          if (text.length > start) spans.push({ start, end: text.length, style: emphasis.styles[1] });
        } else {
          appendNested(inner, emphasis.styles[0]);
        }
        i = emphasis.end;
        continue;
      }
    }

    text += ch;
    i += 1;
  }

  return { text, spans };
}

const LINK_DESTINATION_RE = /\(\s*<?([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+"[^"]*")?\s*\)/y;

/**
 * The link (or image) whose label opens at `start`. A label that reaches the end of the text
 * without closing leaves every bracket still open inside it unclosed too, so those are recorded
 * as having no link.
 */
function matchLink(line: Line, start: number): LinkMatch | null {
  const known = line.links.get(start);
  if (known !== undefined) return known;
  const { source, scan } = line;
  const opens: number[] = [];
  let i = start;
  for (; i < source.length; i++) {
    if (!spend(scan, 1)) return null;
    if (source[i] === '\\') {
      i += 1;
      continue;
    }
    if (source[i] === '[') opens.push(i);
    if (source[i] === ']') {
      opens.pop();
      if (opens.length === 0) break;
    }
  }
  if (i >= source.length) {
    for (const at of opens) line.links.set(at, null);
    return null;
  }
  let link: LinkMatch | null = null;
  if (source[i + 1] === '(') {
    LINK_DESTINATION_RE.lastIndex = i + 1;
    const rest = LINK_DESTINATION_RE.exec(source);
    if (rest) {
      spend(scan, rest[0].length);
      link = { label: source.slice(start + 1, i), url: rest[1], end: i + 1 + rest[0].length };
    }
  }
  line.links.set(start, link);
  return link;
}

function matchEmphasis(
  line: Line,
  start: number
): { innerStart: number; innerEnd: number; end: number; styles: InlineStyle[] } | null {
  const { source } = line;
  const ch = source[start];
  const run = runEnd(line, start) - start;

  if (ch === '_' && bindsUnderscore(source[start - 1])) return null;

  const candidates: Array<{ delim: string; styles: InlineStyle[] }> =
    ch === '~'
      ? [{ delim: '~~', styles: ['strike'] }]
      : [
          { delim: ch.repeat(3), styles: ['bold', 'italic'] },
          { delim: ch.repeat(2), styles: ['bold'] },
          { delim: ch, styles: ['italic'] },
        ];

  for (const { delim, styles } of candidates) {
    if (delim.length > run) continue;
    const innerStart = start + delim.length;
    if (isSpace(source[innerStart])) continue;
    const close = findCloser(line, delim, innerStart);
    if (close === -1) continue;
    return { innerStart, innerEnd: close, end: close + delim.length, styles };
  }
  return null;
}

/** Split markdown into paragraphs, one per line, with block markers removed. */
export function parseBlocks(markdown: string, scan: Scan = newScan(markdown.length)): Paragraph[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs: Paragraph[] = [];
  let fence: string | null = null;
  // Indent widths of the open list levels, outermost first.
  let listIndents: number[] = [];

  for (const line of lines) {
    if (fence !== null) {
      const close = FENCE_RE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && line.trim() === close[1]) {
        fence = null;
        continue;
      }
      paragraphs.push({ text: line, spans: line ? [{ start: 0, end: line.length, style: 'code' }] : [], code: true });
      continue;
    }

    const open = FENCE_RE.exec(line);
    if (open) {
      fence = open[1];
      listIndents = [];
      continue;
    }

    const list = BULLET_RE.exec(line) ?? NUMBER_RE.exec(line);
    if (list && !RULE_RE.test(line)) {
      const width = indentWidth(list[1]);
      while (listIndents.length > 0 && width < listIndents[listIndents.length - 1]) listIndents.pop();
      if (listIndents.length === 0 || width > listIndents[listIndents.length - 1]) listIndents.push(width);
      const kind: ListKind = BULLET_RE.test(line) ? 'bullet' : 'number';
      paragraphs.push({ ...parseInline(list[3], scan), list: { kind, level: listIndents.length - 1 } });
      continue;
    }
    listIndents = [];

    if (RULE_RE.test(line)) {
      paragraphs.push({ text: '', spans: [] });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      paragraphs.push({ ...parseInline(headingText(heading[3]), scan), heading: heading[1].length });
      continue;
    }
    const emptyHeading = EMPTY_HEADING_RE.exec(line);
    if (emptyHeading) {
      paragraphs.push({ text: '', spans: [], heading: emptyHeading[1].length });
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote) {
      paragraphs.push({ ...parseInline(quote[1], scan), quote: true });
      continue;
    }

    paragraphs.push(parseInline(line, scan));
  }

  return paragraphs;
}

function isBlock(paragraph: Paragraph): boolean {
  return paragraph.heading !== undefined || paragraph.list !== undefined || !!paragraph.quote || !!paragraph.code;
}

function textStyleFor(span: Span): { textStyle: docs_v1.Schema$TextStyle; fields: string } {
  switch (span.style) {
    case 'bold':
      return { textStyle: { bold: true }, fields: 'bold' };
    case 'italic':
      return { textStyle: { italic: true }, fields: 'italic' };
    case 'strike':
      return { textStyle: { strikethrough: true }, fields: 'strikethrough' };
    case 'code':
      return { textStyle: { weightedFontFamily: { fontFamily: MONOSPACE_FONT } }, fields: 'weightedFontFamily' };
    case 'link':
      return {
        textStyle: { link: { url: span.url }, underline: true, foregroundColor: LINK_COLOR },
        fields: 'link,underline,foregroundColor',
      };
  }
}

/**
 * The requests that insert `markdown` at `options.index` and format it. Send them in one
 * batchUpdate, in this order: list bullets go last, from the end backwards, because creating
 * them removes the tabs that carry each item's nesting level and so moves the text after it.
 */
export function markdownToDocsRequests(markdown: string, options: MarkdownInsertOptions): docs_v1.Schema$Request[] {
  // Offsets are counted on the text as Docs stores it, without the characters it strips.
  const paragraphs = parseBlocks(normalizeInsertText(markdown).text);
  if (options.continuesParagraph && paragraphs.length > 0 && isBlock(paragraphs[0])) {
    paragraphs.unshift({ text: '', spans: [] });
  }

  const tab = options.tabId !== undefined ? { tabId: options.tabId } : {};
  const range = (startIndex: number, endIndex: number) => ({ startIndex, endIndex, ...tab });

  let text = '';
  const placed: Array<{ paragraph: Paragraph; start: number; textStart: number; end: number }> = [];
  paragraphs.forEach((paragraph, n) => {
    if (n > 0) text += '\n';
    const start = text.length;
    if (paragraph.list) text += '\t'.repeat(paragraph.list.level);
    const textStart = text.length;
    text += paragraph.text;
    placed.push({ paragraph, start, textStart, end: text.length });
  });

  if (text.length === 0) return [];

  const base = options.index;
  const requests: docs_v1.Schema$Request[] = [
    { insertText: { location: { index: base, ...tab }, text } },
    // The inserted text must not take on the style of the text it lands next to.
    { updateTextStyle: { range: range(base, base + text.length), textStyle: {}, fields: ALL_TEXT_KEYS } },
  ];

  // The first line of an append continues the paragraph it lands in and keeps that
  // paragraph's style. The line after a trailing newline is the paragraph that was already
  // there, so it is left alone too.
  const own = placed.filter((entry, n) => {
    if (n === 0 && options.continuesParagraph) return false;
    if (n === placed.length - 1 && n > 0 && entry.end === entry.start && text.endsWith('\n')) return false;
    return true;
  });

  // New paragraphs copy the style and list of the one they split from (a heading, a bullet), so
  // they start from plain body text; the markdown's own headings, quotes and lists follow.
  if (own.length > 0) {
    const first = own[0].start;
    const last = own[own.length - 1].end;
    const ownRange = range(base + first, base + Math.max(last, first + 1));
    requests.push(
      { deleteParagraphBullets: { range: ownRange } },
      {
        updateParagraphStyle: {
          range: ownRange,
          paragraphStyle: { namedStyleType: 'NORMAL_TEXT', indentStart: NO_INDENT, indentFirstLine: NO_INDENT },
          fields: 'namedStyleType,indentStart,indentFirstLine',
        },
      }
    );
  }

  for (const entry of own) {
    const { paragraph } = entry;
    const paragraphRange = range(base + entry.start, base + entry.start + 1);
    if (paragraph.heading !== undefined) {
      requests.push({
        updateParagraphStyle: {
          range: paragraphRange,
          paragraphStyle: { namedStyleType: `HEADING_${paragraph.heading}` },
          fields: 'namedStyleType',
        },
      });
    } else if (paragraph.quote) {
      requests.push({
        updateParagraphStyle: {
          range: paragraphRange,
          paragraphStyle: { indentStart: { magnitude: QUOTE_INDENT_PT, unit: 'PT' } },
          fields: 'indentStart',
        },
      });
    }
  }

  for (const entry of placed) {
    for (const span of entry.paragraph.spans) {
      if (span.end <= span.start) continue;
      requests.push({
        updateTextStyle: {
          range: range(base + entry.textStart + span.start, base + entry.textStart + span.end),
          ...textStyleFor(span),
        },
      });
    }
  }

  // Consecutive list items form one list, and the outermost item's kind picks its glyphs; a
  // top-level item of the other kind starts a new list.
  const lists: Array<{ start: number; end: number; kind: ListKind }> = [];
  let current: { start: number; end: number; kind: ListKind } | null = null;
  for (const entry of own) {
    const list = entry.paragraph.list;
    if (!list) {
      current = null;
      continue;
    }
    const switchesKind = list.level === 0 && current !== null && current.kind !== list.kind;
    if (current && current.end === entry.start - 1 && !switchesKind) {
      current.end = entry.end;
    } else {
      current = { start: entry.start, end: entry.end, kind: list.kind };
      lists.push(current);
    }
  }
  for (const list of lists.reverse()) {
    requests.push({
      createParagraphBullets: {
        range: range(base + list.start, base + Math.max(list.end, list.start + 1)),
        bulletPreset: list.kind === 'number' ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE',
      },
    });
  }

  return requests;
}
