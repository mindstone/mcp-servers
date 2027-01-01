import { expect, it } from 'vitest';
import { formatEmailsAsText } from '../src/tools/gmail-handlers.js';
import { outboundGmailMessage, stubGmailSearch } from './fixtures/outbound-gmail.js';

const email = 'host@example.com';
const query = 'in:sent to:jane@example.com';
const envelope = { subject: 'Meeting recap', to: ['jane@example.com'] };
const plain = '  Hi Jane.\n\nHere is the café recap.  \n';
const html = `<html><body><p>Hi Jane.</p>${'<p>A café recap.</p>'.repeat(100)}</body></html>`;
const timestamp = Date.UTC(2026, 11, 18, 19, 0);

it.each([false, true])('reads the complete outbound multipart body (HTML=%s)', async isHtml => {
  const body = isHtml ? html : plain;
  const subject = isHtml ? 'Recap — Café' : envelope.subject;
  const wireSubject = isHtml ? '=?UTF-8?B?UmVjYXAg4oCUIENhZsOp?=' : subject;
  const message = outboundGmailMessage({ ...envelope, subject, body, isHtml }, email, timestamp);
  expect(message.payload?.headers).toContainEqual({ name: 'Subject', value: wireSubject });
  const { reader, lists, reads } = stubGmailSearch(message);
  const result = await reader.getEmails({ email, search: { content: query }, options: { includeBody: true, includeHeaders: true } });
  expect(lists).toEqual([expect.objectContaining({ q: query, userId: 'me' })]);
  expect(reads).toEqual([expect.objectContaining({ format: 'full', id: message.id })]);
  expect(result.emails).toEqual([expect.objectContaining({ body, id: message.id, subject: wireSubject, labelIds: ['SENT'], hasAttachment: false,
    headers: expect.objectContaining({ From: email, To: envelope.to[0], Subject: wireSubject }) })]);
  expect(result.resultSummary).toMatchObject({ returned: 1, hasMore: false, searchCriteria: { content: query } });
});

it('prefers plain text across nested alternatives and omits the body when it was not requested', async () => {
  const message = outboundGmailMessage({ ...envelope, body: html, isHtml: true }, email, timestamp);
  const text = outboundGmailMessage({ ...envelope, body: plain }, email, timestamp);
  message.payload!.parts = [{ mimeType: 'multipart/alternative', parts: [...message.payload!.parts!, ...text.payload!.parts!] }];
  const { reader } = stubGmailSearch(message);
  const result = await reader.getEmails({ email, search: { content: query }, options: { includeBody: true } });
  expect(result.emails[0].body).toBe(plain);
  const headersOnly = await reader.getEmails({ email, search: { content: query }, options: { includeBody: false } });
  expect(headersOnly.emails[0].body).toBe('');
});

it.each([
  [true, true],
  [false, false],
  // Some callers send a yes/no option as text.
  ['true' as unknown as boolean, true],
  ['false' as unknown as boolean, false],
])('looks everywhere only when includeSpam is yes (%j)', async (includeSpam, everywhere) => {
  const { reader, lists } = stubGmailSearch();
  await reader.getEmails({ email, search: { from: 'jane@example.com', includeSpam } });
  expect(lists[0].q?.includes('in:anywhere')).toBe(everywhere);
});

it('says there is more when Gmail sends an empty page with a next page', async () => {
  const { reader, page } = stubGmailSearch();
  page.nextPageToken = 'next';
  const result = await reader.getEmails({ email, search: { content: query } });
  expect(result).toMatchObject({ emails: [], nextPageToken: 'next', resultSummary: { returned: 0, hasMore: true } });
  expect(formatEmailsAsText(result)).toContain('page_token: "next"');
  delete page.nextPageToken;
  const last = await reader.getEmails({ email, search: { content: query } });
  expect(last).not.toHaveProperty('nextPageToken');
  expect(last.resultSummary.hasMore).toBe(false);
  expect(formatEmailsAsText(last)).toBe('No emails found matching your search criteria.');
});

it('returns the snippet as plain text, not with the escapes Gmail sends', async () => {
  const message = outboundGmailMessage({ ...envelope, body: plain }, email, timestamp);
  message.snippet = 'We&#39;re inviting you to Q&amp;A &quot;live&quot; &#x2014; &lt;b&gt; &unknown; &#0;';
  const { reader } = stubGmailSearch(message);
  const result = await reader.getEmails({ email, search: { content: query }, options: { includeBody: false } });
  expect(result.emails[0].snippet).toBe('We\'re inviting you to Q&A "live" \u2014 <b> &unknown; &#0;');
});

it.each([false, true])('ends a long result with the next-page mark, where a shortened view still shows it (threaded %s)', async threadedView => {
  const messages = Array.from({ length: 100 }, (_, i) => ({
    ...outboundGmailMessage({ ...envelope, body: plain }, email, timestamp), id: `message-${i}`, threadId: `thread-${i}` }));
  const { reader, page } = stubGmailSearch(...messages);
  page.nextPageToken = 'next';
  const longQuery = `in:inbox ${Array.from({ length: 50 }, (_, i) => `-from:sender-${i}@example.com`).join(' ')}`;
  const result = JSON.stringify(await reader.getEmails({ email, search: { content: longQuery }, options: { threadedView } }), null, 2);
  expect(result.length).toBeGreaterThan(20_000);
  expect(result.slice(-1024)).toContain('"nextPageToken": "next"');
  expect(result.slice(-1024)).toContain('"hasMore": true');
});
