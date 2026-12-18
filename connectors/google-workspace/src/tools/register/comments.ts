import { z } from 'zod';
import {
  handleListComments,
  handleCreateComment,
  handleResolveComment,
  handleReplyToComment,
  handleDeleteComment
} from '../comments-handlers.js';
import { aliased, emailShape, string, number, boolean } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const listCommentsSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  page_size: number.optional(),
  page_token: string.optional(),
  include_deleted: boolean.optional(),
}), { file_id: 'fileId', page_size: 'pageSize', page_token: 'pageToken', include_deleted: 'includeDeleted' });

const createCommentSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  content: string,
}), { file_id: 'fileId' });

const resolveCommentSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  comment_id: string,
  action: z.enum(['resolve', 'reopen']),
}), { file_id: 'fileId', comment_id: 'commentId' });

const replyToCommentSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  comment_id: string,
  content: string,
}), { file_id: 'fileId', comment_id: 'commentId' });

const deleteCommentSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  comment_id: string,
}), { file_id: 'fileId', comment_id: 'commentId' });

export function registerComments(register: RegisterTool): void {
  register('list_workspace_comments', listCommentsSchema,
    'Invalid list comments parameters. Required: file_id (string). Optional: page_size, page_token, include_deleted.',
    handleListComments);
  register('create_workspace_comment', createCommentSchema,
    'Invalid create comment parameters. Required: file_id (string), content (string).',
    handleCreateComment);
  register('resolve_workspace_comment', resolveCommentSchema,
    'Invalid resolve comment parameters. Required: file_id (string), comment_id (string), action ("resolve" | "reopen").',
    handleResolveComment);
  register('reply_to_workspace_comment', replyToCommentSchema,
    'Invalid reply to comment parameters. Required: file_id (string), comment_id (string), content (string).',
    handleReplyToComment);
  register('delete_workspace_comment', deleteCommentSchema,
    'Invalid delete comment parameters. Required: file_id (string), comment_id (string).',
    handleDeleteComment);
}
