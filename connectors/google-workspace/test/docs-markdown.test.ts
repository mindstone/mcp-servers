import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { docs_v1 } from 'googleapis';
import { mswServer } from './fixtures/setup.js';
import { markdownToDocsRequests, parseBlocks, parseInline } from '../src/modules/docs/markdown.js';
import { ALL_TEXT_KEYS } from '../src/modules/docs/tabs.js';

const EMAIL = 'user@example.com';
const DOCS_ROOT = 'https://docs.googleapis.com/v1/documents';

type ToolResponse = { isError?: boolean; content: Array<{ text: string }> };

let directory: string | undefined;

async function loadServer() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-markdown-'));
  const credentials = path.join(directory, 'credentials');
  fs.mkdirSync(credentials);
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({
    accounts: [{ email: EMAIL, category: 'work' }],
  }));
  fs.writeFileSync(path.join(credentials, 'user-example-com.token.json'), JSON.stringify({
    access_token: 'test-access-token',
    refresh_token: 'test-refresh-token',
    expiry_date: Date.now() + 3_600_000,
    scope: 'https://www.googleapis.com/auth/documents',
  }));

  vi.stubEnv('ACCOUNTS_PATH', path.join(directory, 'accounts.json'));
  vi.stubEnv('CREDENTIALS_PATH', credentials);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-secret');
  vi.stubEnv('MCP_WORKSPACE_PATH', directory);
  vi.resetModules();

  const { initializeAllServices } = await import('../src/utils/service-initializer.js');
  await initializeAllServices();
  const { GSuiteServer } = await import('../src/tools/server.js');
  const server = new GSuiteServer() as unknown as {
    server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<ToolResponse>> };
  };
  const handler = server.server._requestHandlers.get('tools/call');
  if (!handler) throw new Error('Tool call handler is not registered');
  return (name: string, args: Record<string, unknown>) =>
    handler({ method: 'tools/call', params: { name, arguments: { email: EMAIL, ...args } } }, {});
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/** One paragraph of text in a document body, ending at `endIndex`. */
function bodyEndingAt(endIndex: number): docs_v1.Schema$Body {
  return {
    content: [
      { endIndex: 1, sectionBreak: {} },
      {
        startIndex: 1,
        endIndex,
        paragraph: { elements: [{ startIndex: 1, endIndex, textRun: { content: 'x'.repeat(endIndex - 2) + '\n' } }] },
      },
    ],
  };
}

function captureBatchUpdates(): docs_v1.Schema$Request[][] {
  const batches: docs_v1.Schema$Request[][] = [];
  mswServer.use(
    http.post(DOCS_ROOT, () => HttpResponse.json({ documentId: 'doc-1', title: 'Plan' })),
    http.get(`${DOCS_ROOT}/doc-1`, () => HttpResponse.json({ documentId: 'doc-1', title: 'Plan', body: bodyEndingAt(12) })),
    http.post(`${DOCS_ROOT}/doc-1\\:batchUpdate`, async ({ request }) => {
      const body = (await request.json()) as docs_v1.Schema$BatchUpdateDocumentRequest;
      batches.push(body.requests ?? []);
      return HttpResponse.json({ documentId: 'doc-1', replies: [] });
    }),
  );
  return batches;
}

function insertedText(requests: docs_v1.Schema$Request[]): string {
  return requests.flatMap((request) => (request.insertText?.text !== undefined ? [request.insertText.text] : [])).join('');
}

const MARKDOWN = '# Q3 plan\n\nShip the **new onboarding** by Friday.\n\n- Draft copy\n- Review with *design*';

describe('Docs tools write markdown as formatting, not as literal markers', () => {
  it.each([
    ['create_workspace_document', { title: 'Plan', content: MARKDOWN }],
    ['replace_workspace_document', { document_id: 'doc-1', content: MARKDOWN }],
    ['append_to_workspace_document', { document_id: 'doc-1', text: `\n${MARKDOWN}` }],
  ])('%s', async (tool, args) => {
    const batches = captureBatchUpdates();
    const call = await loadServer();

    const response = await call(tool, args);

    expect(response.isError).toBeFalsy();
    expect(batches).toHaveLength(1);
    const requests = batches[0];
    const text = insertedText(requests);
    expect(text).not.toMatch(/[#*]/);
    expect(text).toContain('Q3 plan');
    expect(text).toContain('Ship the new onboarding by Friday.');
    expect(requests.some((request) => request.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_1')).toBe(true);
    expect(requests.some((request) => request.updateTextStyle?.textStyle?.bold === true)).toBe(true);
    expect(requests.some((request) => request.updateTextStyle?.textStyle?.italic === true)).toBe(true);
    expect(requests.some((request) => request.createParagraphBullets?.bulletPreset === 'BULLET_DISC_CIRCLE_SQUARE')).toBe(true);
  });
});

/** Apply the inserted text to a plain string body, so styled ranges can be read back as text. */
function slice(requests: docs_v1.Schema$Request[], range: docs_v1.Schema$Range | undefined, base: number): string {
  const text = insertedText(requests);
  return text.slice((range?.startIndex ?? 0) - base, (range?.endIndex ?? 0) - base);
}

describe('markdownToDocsRequests', () => {
  it('styles exactly the words the markers surrounded', () => {
    const requests = markdownToDocsRequests('Ship **this** and _that_, see [the brief](https://example.com/b).', { index: 1 });
    const styled = (pick: (style: docs_v1.Schema$TextStyle) => unknown) =>
      requests
        .filter((request) => request.updateTextStyle && pick(request.updateTextStyle.textStyle ?? {}))
        .map((request) => slice(requests, request.updateTextStyle?.range, 1));

    expect(insertedText(requests)).toBe('Ship this and that, see the brief.');
    expect(styled((style) => style.bold)).toEqual(['this']);
    expect(styled((style) => style.italic)).toEqual(['that']);
    expect(styled((style) => style.link?.url)).toEqual(['the brief']);
  });

  it('starts at the given index and carries the tab id on every location and range', () => {
    const requests = markdownToDocsRequests('## Notes\n- one', { index: 40, tabId: 't.abc' });

    expect(requests[0].insertText?.location).toEqual({ index: 40, tabId: 't.abc' });
    for (const request of requests.slice(1)) {
      const range = Object.values(request)[0] as { range?: docs_v1.Schema$Range };
      expect(range.range?.tabId).toBe('t.abc');
      expect(range.range?.startIndex).toBeGreaterThanOrEqual(40);
    }
  });

  it('clears styles the inserted text would inherit and makes every new paragraph plain body text', () => {
    const requests = markdownToDocsRequests('Plain line\nSecond line', { index: 1 });

    expect(requests[1].updateTextStyle).toEqual({ range: { startIndex: 1, endIndex: 23 }, textStyle: {}, fields: ALL_TEXT_KEYS });
    expect(requests[2].deleteParagraphBullets?.range).toEqual({ startIndex: 1, endIndex: 23 });
    expect(requests[3].updateParagraphStyle?.paragraphStyle).toEqual({
      namedStyleType: 'NORMAL_TEXT',
      indentStart: { magnitude: 0, unit: 'PT' },
      indentFirstLine: { magnitude: 0, unit: 'PT' },
    });
  });

  it('takes new paragraphs of an append out of the list the document ends with, but not the line it continues', () => {
    const requests = markdownToDocsRequests(' more\n## Next\nBody', { index: 12, continuesParagraph: true });

    const removed = requests.find((request) => request.deleteParagraphBullets);
    expect(removed?.deleteParagraphBullets?.range).toEqual({ startIndex: 18, endIndex: 27 });
    const heading = requests.findIndex((request) => request.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_2');
    expect(requests.indexOf(removed as docs_v1.Schema$Request)).toBeLessThan(heading);
  });

  it('counts offsets on the text as Docs stores it, without the characters it strips', () => {
    const requests = markdownToDocsRequests('A\u0000 **b**\u0001', { index: 1 });

    expect(insertedText(requests)).toBe('A b');
    expect(requests[1].updateTextStyle?.range).toEqual({ startIndex: 1, endIndex: 4 });
    const bold = requests.find((request) => request.updateTextStyle?.textStyle?.bold);
    expect(slice(requests, bold?.updateTextStyle?.range, 1)).toBe('b');
  });

  it('leaves the paragraph an append continues alone, but starts a new one for a heading', () => {
    const continued = markdownToDocsRequests(' and more', { index: 12, continuesParagraph: true });
    expect(insertedText(continued)).toBe(' and more');
    expect(continued.some((request) => request.updateParagraphStyle)).toBe(false);

    const heading = markdownToDocsRequests('## Next steps', { index: 12, continuesParagraph: true });
    expect(insertedText(heading)).toBe('\nNext steps');
    const headingStyle = heading.find((request) => request.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_2');
    expect(headingStyle?.updateParagraphStyle?.range?.startIndex).toBe(13);
  });

  it('nests list items by indent with leading tabs, and creates the lists last, from the end backwards', () => {
    const requests = markdownToDocsRequests('1. First\n   - detail\n2. Second\n\n- other', { index: 1 });

    expect(insertedText(requests)).toBe('First\n\tdetail\nSecond\n\nother');
    const bullets = requests.filter((request) => request.createParagraphBullets);
    expect(requests.slice(-bullets.length)).toEqual(bullets);
    expect(bullets.map((request) => request.createParagraphBullets?.bulletPreset)).toEqual([
      'BULLET_DISC_CIRCLE_SQUARE',
      'NUMBERED_DECIMAL_ALPHA_ROMAN',
    ]);
    expect(bullets[1].createParagraphBullets?.range).toEqual({ startIndex: 1, endIndex: 21 });
  });

  it('starts a new list when a top-level item changes kind', () => {
    for (const [markdown, presets] of [
      ['- bullet\n1. numbered', ['NUMBERED_DECIMAL_ALPHA_ROMAN', 'BULLET_DISC_CIRCLE_SQUARE']],
      ['1. numbered\n- bullet', ['BULLET_DISC_CIRCLE_SQUARE', 'NUMBERED_DECIMAL_ALPHA_ROMAN']],
    ] as const) {
      const bullets = markdownToDocsRequests(markdown, { index: 1 }).filter((request) => request.createParagraphBullets);
      expect(bullets.map((request) => request.createParagraphBullets?.bulletPreset)).toEqual(presets);
    }
  });

  it('styles nested emphasis without leaving markers behind', () => {
    const styled = (source: string) => {
      const { text, spans } = parseInline(source);
      return { text, spans: spans.map((span) => [span.style, text.slice(span.start, span.end)]).sort() };
    };

    expect(styled('*outer **bold** outer*')).toEqual({ text: 'outer bold outer', spans: [['bold', 'bold'], ['italic', 'outer bold outer']] });
    expect(styled('**bold *italic***')).toEqual({ text: 'bold italic', spans: [['bold', 'bold italic'], ['italic', 'italic']] });
    // Markers inside a link, image or address are theirs, not the emphasis around them.
    expect(styled('**a [x](https://example.com/a*b) z**')).toEqual({ text: 'a x z', spans: [['bold', 'a x z'], ['link', 'x']] });
    expect(styled('**![a*](./a.png)**')).toEqual({ text: '![a*](./a.png)', spans: [['bold', '![a*](./a.png)']] });
    expect(styled('**see https://example.com/a*b**')).toEqual({ text: 'see https://example.com/a*b', spans: [['bold', 'see https://example.com/a*b']] });
    expect(styled('(see https://example.com/a_b).')).toEqual({ text: '(see https://example.com/a_b).', spans: [] });
    // A closing run with markers to spare closes the emphasis and keeps the rest as text.
    expect(styled('**bold***')).toEqual({ text: 'bold*', spans: [['bold', 'bold']] });
    expect(styled('__x___')).toEqual({ text: 'x_', spans: [['bold', 'x']] });
    expect(styled('***both****')).toEqual({ text: 'both*', spans: [['bold', 'both'], ['italic', 'both']] });
  });

  it('keeps text that only looks like markdown as it was written', () => {
    expect(parseInline('snake_case_name and 2 * 3 * 4 and #hashtag').text).toBe('snake_case_name and 2 * 3 * 4 and #hashtag');
    expect(parseInline('a literal \\*star\\*').text).toBe('a literal *star*');
    expect(parseBlocks('#hashtag')[0]).toEqual({ text: '#hashtag', spans: [] });
    // A link Google can't open would fail the whole write, so it stays as written.
    expect(parseInline('see [setup](#setup) and [file](./a.md)')).toEqual({ text: 'see [setup](#setup) and [file](./a.md)', spans: [] });
    // Addresses and paths are where something lives: a changed character sends the reader elsewhere.
    for (const literal of [
      'https://example.com/_report_/2026',
      'open /tmp/_archive_/notes',
      'C:\\Users\\_archive_\\report.txt',
      'www.example.com/*draft*',
      '\\\\server\\share\\report.txt',
      'Open "C:\\Users\\_archive_\\report.txt"',
      '![chart](https://example.com/chart.png)',
    ]) {
      expect(parseInline(literal)).toEqual({ text: literal, spans: [] });
    }
  });

  it('writes code blocks without their fences, in a monospace font, and inline code untouched', () => {
    const requests = markdownToDocsRequests('```js\nconst a = **b**;\n```\nUse `npm *run*`', { index: 1 });

    expect(insertedText(requests)).toBe('const a = **b**;\nUse npm *run*');
    const mono = requests.filter((request) => request.updateTextStyle?.textStyle?.weightedFontFamily);
    expect(mono.map((request) => slice(requests, request.updateTextStyle?.range, 1))).toEqual(['const a = **b**;', 'npm *run*']);
  });

  it('counts ranges in UTF-16 units, so characters outside the basic plane keep styles aligned', () => {
    const requests = markdownToDocsRequests('😀 **𝄞 notes** and [🎵 tune](https://example.com/t)', { index: 7 });

    expect(insertedText(requests)).toBe('😀 𝄞 notes and 🎵 tune');
    const styled = requests.filter((request) => request.updateTextStyle?.fields && request.updateTextStyle.fields !== ALL_TEXT_KEYS);
    expect(styled.map((request) => [request.updateTextStyle?.range?.startIndex, slice(requests, request.updateTextStyle?.range, 7)])).toEqual([
      [10, '𝄞 notes'],
      [23, '🎵 tune'],
    ]);
  });

  it('makes a link clickable only for web and mail addresses', () => {
    for (const unsafe of [
      '[run](javascript:alert(1))',
      '[run](JavaScript:alert(1))',
      '[file](file:///etc/passwd)',
      '[page](data:text/html,hi)',
      '[app](vbscript:msgbox)',
      '<javascript:alert(1)>',
      '<file:///etc/passwd>',
    ]) {
      expect(parseInline(unsafe).spans.filter((span) => span.style === 'link')).toEqual([]);
    }
    expect(parseInline('[a](HTTPS://example.com) [b](mailto:a@example.com) <https://example.com>').spans.map((span) => span.url)).toEqual([
      'HTTPS://example.com',
      'mailto:a@example.com',
      'https://example.com',
    ]);
  });

  it('parses hostile text in time that grows with its length, keeping every character', () => {
    // Markers that never close, or close only at the far end, once made each opener rescan the
    // rest of the paragraph, so a long paragraph of them stalled every tool on the server.
    const n = 40_000;
    const long = 'a'.repeat(180_000);
    const openers = '*a '.repeat(3_500);
    const hostile = {
      'unclosed stars': '*a '.repeat(n),
      'unclosed underscores': '_a '.repeat(n),
      'unclosed double stars': '**a '.repeat(n),
      'unclosed triple stars': '***a '.repeat(n),
      'unclosed double tildes': '~~a '.repeat(n),
      'openers closed once at the end': '*a '.repeat(n) + 'b*',
      'emphasis that closes and reopens': '*a **b* '.repeat(n / 2),
      'stars between words': '*a*b'.repeat(n),
      'unclosed brackets': 'a ' + '['.repeat(3 * n),
      'unclosed link labels': '[a '.repeat(n),
      'unclosed image labels': '![a '.repeat(n),
      'angle brackets': 'a ' + '<'.repeat(3 * n),
      'unmatched closing parentheses': 'https://example.com/' + ')'.repeat(3 * n),
      'nested emphasis': '*a '.repeat(n / 2) + 'b' + ' c*'.repeat(n / 2),
      'a long run of stars': 'a ' + '*'.repeat(3 * n),
      'a long run of underscores': 'a ' + '_'.repeat(3 * n),
      'a long run of backticks': 'a ' + '`'.repeat(3 * n),
      'a long run of tildes': 'a ' + '~'.repeat(3 * n),
      'openers before a long address': openers + 'https://example.com/' + long,
      'openers before a long link': openers + '[x](https://example.com/' + long + ')',
      'openers before a long autolink': openers + '<https://example.com/' + long + '>',
      'openers before an address ending in stars': openers + 'https://a' + '*'.repeat(long.length),
      'a heading with a long gap': '# a' + ' '.repeat(3 * n) + 'b',
      'a heading whose gap ends in a line separator': '# ' + ' '.repeat(60_000) + 'a b',
      'a bullet whose gap ends in a line separator': '- ' + ' '.repeat(60_000) + 'a b',
      'a numbered item whose gap ends in a line separator': '1. ' + ' '.repeat(60_000) + 'a b',
      'a link label of nested links': '[a '.repeat(n) + 'b' + '](https://example.com)'.repeat(n),
      'unclosed code runs': Array.from({ length: 400 }, (_, k) => '`'.repeat(k + 1) + 'a ').join('') + 'x '.repeat(n),
    };
    for (const [name, source] of Object.entries(hostile)) {
      const started = performance.now();
      const requests = markdownToDocsRequests(source, { index: 1 });
      const elapsed = performance.now() - started;
      expect({ name, fast: elapsed < 3000 }).toEqual({ name, fast: true });
      // Whatever is or isn't formatted, no letter of the text is lost or invented (a formatted link
      // shows its label, not its address), and every style stays inside the inserted text.
      const unmarked = (text: string) => text.replace(/https:\/\/example\.com\/?a*/g, '').replace(/[*_~`[\]<>()#\s]/g, '');
      const inserted = insertedText(requests);
      expect({ name, kept: unmarked(inserted) === unmarked(source) }).toEqual({ name, kept: true });
      for (const request of requests) {
        const range = request.updateTextStyle?.range ?? request.updateParagraphStyle?.range;
        if (!range) continue;
        expect({ name, inside: range.startIndex! >= 1 && range.endIndex! <= 1 + inserted.length }).toEqual({ name, inside: true });
      }
    }
  }, 60_000);

  it('keeps markup nested past a sane depth as text, rather than running out of stack', () => {
    const deep = '['.repeat(4_000) + 'x' + '](https://a)'.repeat(4_000);
    const stars = '*a '.repeat(4_000) + 'x' + ' a*'.repeat(4_000);
    for (const source of [deep, stars, `${deep}\n\`\`\`\n${'x'.repeat(100_000)}\n\`\`\``]) {
      const requests = markdownToDocsRequests(source, { index: 1 });
      expect(insertedText(requests)).toContain('x');
    }
  });

  it('writes the rest of the text exactly as it stands once its formatting work is used up', () => {
    const source = 'Ship **this** and _that_, then `run` it.';
    expect(parseInline(source, { steps: 0 })).toEqual({ text: source, spans: [] });
    const unmarked = (text: string) => text.replace(/[*_`\s]/g, '');
    for (let steps = 0; steps < 200; steps++) {
      const { text, spans } = parseInline(source, { steps });
      // However far formatting got, no character is lost or invented, and each style covers
      // exactly the words its markers surrounded.
      expect(unmarked(text)).toBe(unmarked(source));
      for (const span of spans) {
        expect({ steps, styled: text.slice(span.start, span.end) }).toEqual({ steps, styled: { bold: 'this', italic: 'that', code: 'run' }[span.style as string] });
      }
    }
    expect(parseInline(source).text).toBe('Ship this and that, then run it.');
  });

  it('formats up to where the work ran out and writes the rest exactly as written', () => {
    const source = '😀 **𝄞 bold** see [the brief](https://example.com/b) and _that_.';
    const bold = { start: 3, end: 10, style: 'bold' };
    const link = { start: 15, end: 24, style: 'link', url: 'https://example.com/b' };
    const stages = [
      { text: source, spans: [] },
      { text: '😀 𝄞 bold see [the brief](https://example.com/b) and _that_.', spans: [bold] },
      { text: '😀 𝄞 bold see the brief and _that_.', spans: [bold, link] },
      { text: '😀 𝄞 bold see the brief and that.', spans: [bold, link, { start: 29, end: 33, style: 'italic' }] },
    ];
    const seen = new Set<number>();
    for (let steps = 0; steps < 400; steps++) {
      const result = parseInline(source, { steps });
      const stage = stages.findIndex((expected) => JSON.stringify(expected) === JSON.stringify(result));
      expect({ steps, stage: stage >= 0 }).toEqual({ steps, stage: true });
      seen.add(stage);
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3]);
  });

  it('still formats ordinary text that has a few markers that never close', () => {
    const prose = 'Set the _id and _rev fields, then *note the result. ';
    for (const source of [`${prose.repeat(100)}Finally **save** it.`, `${prose.repeat(2_000)}Finally **save** it.`, `${'_id '.repeat(2_000)}Finally **save** it.`]) {
      const { text, spans } = parseInline(source);
      const bold = spans.filter((span) => span.style === 'bold');
      expect(bold.map((span) => text.slice(span.start, span.end))).toEqual(['save']);
    }
  });

  it('writes nothing for text with nothing to write', () => {
    expect(markdownToDocsRequests('```\n```', { index: 1 })).toEqual([]);
  });
});
