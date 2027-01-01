import { z } from 'zod';
import {
  handleSearchWorkspaceEmails,
  handleGetWorkspaceEmailThread,
  handleComposeWorkspaceEmail,
  handleSendWorkspaceEmail,
  handleGetWorkspaceGmailSettings,
  handleUpdateWorkspaceVacationResponder,
  handleListWorkspaceSendAs,
  handleArchiveWorkspaceEmail,
  handleTrashWorkspaceEmail,
  handleUntrashWorkspaceEmail,
  handleMarkWorkspaceEmailRead,
  handleMarkWorkspaceEmailUnread,
  handleListWorkspaceDrafts,
  handleGetWorkspaceDraft,
  handleCreateWorkspaceDraft,
  handleUpdateWorkspaceDraft,
  handleDeleteWorkspaceDraft,
  handleSendWorkspaceDraft,
  handleManageWorkspaceDraft,
  handleDownloadWorkspaceAttachment,
  handleUploadWorkspaceAttachment,
  handleDeleteWorkspaceAttachment,
  handleListWorkspaceLabels,
  handleGetWorkspaceLabel,
  handleCreateWorkspaceLabel,
  handleUpdateWorkspaceLabel,
  handleDeleteWorkspaceLabel,
  handleListWorkspaceLabelFilters,
  handleCreateWorkspaceLabelFilter,
  handleUpdateWorkspaceLabelFilter,
  handleDeleteWorkspaceLabelFilter,
  handleManageWorkspaceLabel,
  handleManageWorkspaceLabelAssignment,
  handleManageWorkspaceLabelFilter,
  validateExpectedReplyArguments
} from '../gmail-handlers.js';
import { aliased, emailShape, string, boolean, strings, baseSchema, baseMessage, arraySchema, objectOrArray } from '../input-schemas.js';
import { attachments, sendEmailSchema, sendEmailMessage } from '../gmail-input.js';
import type { RegisterTool } from './registration.js';

const gmailQuickActionMessage = 'Invalid Gmail quick action parameters. Required: message_id (string) or message_ids (string array).';

const gmailQuickActionSchema = aliased(z.union([
  z.object({ ...emailShape, message_id: string, message_ids: arraySchema.optional() }),
  z.object({ ...emailShape, message_id: string.optional(), message_ids: strings }),
]), { message_id: 'messageId', message_ids: 'messageIds' });

const manageDraftSchema = aliased(z.object({
  ...emailShape,
  action: z.enum(['create', 'read', 'update', 'delete', 'send']),
  draft_id: string.optional(),
  data: z.union([z.object({
    to: strings.optional(),
    subject: string.optional(),
    body: string.optional(),
    cc: strings.optional(),
    bcc: strings.optional(),
    isHtml: boolean.optional(),
    attachments: attachments.optional(),
    replyToMessageId: string.optional(),
    threadId: string.optional(),
    references: strings.optional(),
    inReplyTo: string.optional(),
  }), arraySchema]).optional(),
}), { draft_id: 'draftId' });

const manageLabelSchema = aliased(z.object({
  ...emailShape,
  action: z.enum(['create', 'read', 'update', 'delete']),
  label_id: string.optional(),
  message_list_visibility: z.enum(['show', 'hide']).optional(),
  label_list_visibility: z.enum(['labelShow', 'labelHide', 'labelShowIfUnread']).optional(),
  data: z.union([z.object({
    name: string.optional(),
    messageListVisibility: z.enum(['show', 'hide']).optional(),
    labelListVisibility: z.enum(['labelShow', 'labelHide', 'labelShowIfUnread']).optional(),
  }), arraySchema]).optional(),
}), {
  label_id: 'labelId',
  message_list_visibility: 'messageListVisibility',
  label_list_visibility: 'labelListVisibility',
});

const manageLabelAssignmentSchema = aliased(z.object({
  ...emailShape,
  action: z.enum(['add', 'remove']),
  message_id: string,
  label_ids: strings,
}), { message_id: 'messageId', label_ids: 'labelIds' });

const manageLabelFilterSchema = aliased(z.object({
  ...emailShape,
  action: z.enum(['create', 'read', 'update', 'delete']),
  filter_id: string.optional(),
  label_id: string.optional(),
  data: z.union([z.object({
    criteria: objectOrArray.optional(),
    actions: z.object({ addLabel: boolean }).optional(),
  }), arraySchema]).optional(),
}), { filter_id: 'filterId', label_id: 'labelId' });

export function registerGmail(register: RegisterTool): void {
  register('search_workspace_emails', baseSchema, baseMessage, handleSearchWorkspaceEmails);
  register('get_workspace_email_thread', baseSchema, baseMessage, handleGetWorkspaceEmailThread);
  register('compose_workspace_email', sendEmailSchema, sendEmailMessage, handleComposeWorkspaceEmail);
  register('send_workspace_email', sendEmailSchema, sendEmailMessage, (args: Record<string, unknown>, reads) =>
    validateExpectedReplyArguments(args) || handleSendWorkspaceEmail(args, reads), 'deferred');
  register('get_workspace_gmail_settings', baseSchema, baseMessage, handleGetWorkspaceGmailSettings);
  register('update_workspace_vacation_responder', baseSchema, baseMessage, handleUpdateWorkspaceVacationResponder);
  register('list_workspace_send_as', baseSchema, baseMessage, handleListWorkspaceSendAs);
  register('archive_workspace_email', gmailQuickActionSchema,
    gmailQuickActionMessage,
    handleArchiveWorkspaceEmail);
  register('trash_workspace_email', gmailQuickActionSchema, gmailQuickActionMessage, handleTrashWorkspaceEmail);
  register('untrash_workspace_email', gmailQuickActionSchema,
    gmailQuickActionMessage,
    handleUntrashWorkspaceEmail);
  register('mark_workspace_email_read', gmailQuickActionSchema,
    gmailQuickActionMessage,
    handleMarkWorkspaceEmailRead);
  register('mark_workspace_email_unread', gmailQuickActionSchema,
    gmailQuickActionMessage,
    handleMarkWorkspaceEmailUnread);
  register('list_workspace_drafts', aliased(z.object({ ...emailShape, page_token: string.optional() }), { page_token: 'pageToken' }),
    'Invalid draft list parameters. Optional: email, page_token', handleListWorkspaceDrafts);
  register('get_workspace_draft', baseSchema, baseMessage, handleGetWorkspaceDraft);
  register('create_workspace_draft', baseSchema, baseMessage, handleCreateWorkspaceDraft, 'reads');
  register('update_workspace_draft', baseSchema, baseMessage, handleUpdateWorkspaceDraft, 'reads');
  register('delete_workspace_draft', baseSchema, baseMessage, handleDeleteWorkspaceDraft);
  register('send_workspace_draft', baseSchema, baseMessage, handleSendWorkspaceDraft);
  register('manage_workspace_draft', manageDraftSchema,
    'Invalid draft management parameters. Required: email, action',
    handleManageWorkspaceDraft, 'reads');
  register('download_workspace_attachment', baseSchema, baseMessage, handleDownloadWorkspaceAttachment);
  register('upload_workspace_attachment', baseSchema, baseMessage, handleUploadWorkspaceAttachment);
  register('delete_workspace_attachment', baseSchema, baseMessage, handleDeleteWorkspaceAttachment);
  register('list_workspace_labels', baseSchema, baseMessage, handleListWorkspaceLabels);
  register('get_workspace_label', baseSchema, baseMessage, handleGetWorkspaceLabel);
  register('create_workspace_label', baseSchema, baseMessage, handleCreateWorkspaceLabel);
  register('update_workspace_label', baseSchema, baseMessage, handleUpdateWorkspaceLabel);
  register('delete_workspace_label', baseSchema, baseMessage, handleDeleteWorkspaceLabel);
  register('list_workspace_label_filters', baseSchema, baseMessage, handleListWorkspaceLabelFilters);
  register('create_workspace_label_filter', baseSchema, baseMessage, handleCreateWorkspaceLabelFilter);
  register('update_workspace_label_filter', baseSchema, baseMessage, handleUpdateWorkspaceLabelFilter);
  register('delete_workspace_label_filter', baseSchema, baseMessage, handleDeleteWorkspaceLabelFilter);
  register('manage_workspace_label', manageLabelSchema,
    'Invalid label management parameters. Required: email, action',
    handleManageWorkspaceLabel);
  register('manage_workspace_label_assignment', manageLabelAssignmentSchema,
    'Invalid label assignment parameters. Required: email, action, message_id, label_ids',
    handleManageWorkspaceLabelAssignment);
  register('manage_workspace_label_filter', manageLabelFilterSchema,
    'Invalid label filter parameters. Required: email, action',
    handleManageWorkspaceLabelFilter);
}
