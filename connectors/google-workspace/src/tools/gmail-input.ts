import { z } from 'zod';
import { aliased, emailShape, string, strings, number, boolean, validateInput } from './input-schemas.js';
import type { SendEmailArgs } from './types.js';

const attachmentFields = {
  mimeType: string.optional(),
  size: number.optional(),
  id: string.optional(),
  content_id: string.optional(),
};

export const attachments = z.array(z.union([
  z.object({ path: string, content: string.optional(), name: string.optional(), ...attachmentFields }),
  z.object({ content: string, name: string, ...attachmentFields }),
]));

export const sendEmailSchema = aliased(z.object({
  ...emailShape,
  to: strings,
  subject: string,
  body: string,
  cc: strings.optional(),
  bcc: strings.optional(),
  is_html: boolean.optional(),
  reply_to_message_id: string.optional(),
  attachments: attachments.optional(),
}), { is_html: 'isHtml', reply_to_message_id: 'replyToMessageId' });

export const sendEmailMessage = 'Invalid email parameters. Required: email, to, subject, body';

export function assertSendEmailArgs(args: Record<string, unknown>): asserts args is SendEmailArgs {
  validateInput(sendEmailSchema, sendEmailMessage, args);
}
