import type { gmail_v1 } from 'googleapis';
import { GmailAttachmentService } from '../../src/modules/gmail/services/attachment.js';
import { EmailService } from '../../src/modules/gmail/services/email.js';
import { buildMimeMessage } from '../../src/modules/gmail/services/mime-builder.js';
import { SearchService } from '../../src/modules/gmail/services/search.js';

// Convert the sender's single-body MIME to the full Gmail API shape. Gmail supplies From and Date.
export function outboundGmailMessage(input: Parameters<typeof buildMimeMessage>[0], sender: string, timestamp: number): gmail_v1.Schema$Message {
  const mime = Buffer.from(buildMimeMessage(input), 'base64url').toString('utf8');
  const boundary = /boundary="([^"]+)"/.exec(mime)?.[1];
  if (!boundary) throw new Error('Expected outbound multipart MIME');
  const [envelope, part] = mime.split(`--${boundary}`);
  const mimeType = /Content-Type: (text\/(?:plain|html));/.exec(part)?.[1];
  const body = part.split('\r\n\r\n')[1];
  if (!mimeType || !body) throw new Error('Expected a base64-encoded outbound body');
  const headers = envelope.trimEnd().split('\r\n').map(line => {
    const colon = line.indexOf(':');
    return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
  });
  return { id: 'recap-message-1', threadId: 'recap-thread-1', labelIds: ['SENT'], snippet: 'Only a snippet',
    payload: { mimeType: 'multipart/mixed', headers: [...headers, { name: 'From', value: sender },
      { name: 'Date', value: new Date(timestamp).toUTCString() }], parts: [
      { mimeType, body: { data: Buffer.from(body, 'base64').toString('base64url') } },
    ] } };
}

export function stubGmailSearch(...messages: gmail_v1.Schema$Message[]) {
  const lists: gmail_v1.Params$Resource$Users$Messages$List[] = [];
  const reads: gmail_v1.Params$Resource$Users$Messages$Get[] = [];
  const page: { nextPageToken?: string } = {}; // A test sets the token Gmail sends with the page.
  const api = { users: { messages: {
    list: async (request: gmail_v1.Params$Resource$Users$Messages$List) => {
      lists.push(request);
      return { data: { messages: messages.map(({ id }) => ({ id })), ...page } };
    },
    get: async (request: gmail_v1.Params$Resource$Users$Messages$Get) => {
      reads.push(request);
      const data = messages.find(message => message.id === request.id);
      if (!data) throw new Error('Unexpected Gmail message id');
      return { data };
    },
  } } } as unknown as gmail_v1.Gmail;
  return { reader: new EmailService(new SearchService(), GmailAttachmentService.getInstance(), api), lists, page, reads };
}
