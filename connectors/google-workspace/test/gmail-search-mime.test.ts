import { expect, it } from 'vitest';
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

it('returns the snippet as plain text, not with the escapes Gmail sends', async () => {
  const message = outboundGmailMessage({ ...envelope, body: plain }, email, timestamp);
  message.snippet = 'We&#39;re inviting you to Q&amp;A &quot;live&quot; &#x2014; &lt;b&gt; &unknown; &#0;';
  const { reader } = stubGmailSearch(message);
  const result = await reader.getEmails({ email, search: { content: query }, options: { includeBody: false } });
  expect(result.emails[0].snippet).toBe('We\'re inviting you to Q&A "live" \u2014 <b> &unknown; &#0;');
});
