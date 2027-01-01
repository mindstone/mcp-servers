import { z } from 'zod';
import {
  handleListDriveFiles,
  handleSearchDriveFiles,
  handleListSharedDrives,
  handleUploadDriveFile,
  handleDownloadDriveFile,
  handleCreateDriveFolder,
  handleUpdateDrivePermissions,
  handleDeleteDriveFile,
  handleCopyDriveFile,
  handleMoveDriveFile,
  handleTrashDriveFile,
  handleUntrashDriveFile,
  handleListFileRevisions,
  handleDownloadFileRevision,
  handleQueryDriveActivity
} from '../drive-handlers.js';
import { aliased, argumentFields, emailShape, string, number, boolean, strings, baseSchema, baseMessage, arraySchema } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

function driveListMessage(args: unknown): string {
  // Report null options only when the email is valid, preserving diagnostic order. The schema's
  // preprocess turns every other non-object into {}, so null is the only options it refuses outright.
  const fields = argumentFields(args);
  if (fields && emailShape.email.validate(fields.email) && fields.options === null) {
    return "Cannot read properties of null (reading 'folderId')";
  }
  return 'Invalid file list parameters. Required: email';
}

export const driveFileListSchema = z.object({
  ...emailShape,
  options: z.preprocess(value => {
    // Arrays and scalars without named options are accepted as empty options for compatibility.
    if (value !== undefined && value !== null && (Array.isArray(value) || typeof value !== 'object')) return {};
    return value;
  }, z.object({
    folderId: string.optional(),
    query: string.optional(),
    pageSize: number.optional(),
    pageToken: string.optional(),
    orderBy: z.union([string, strings]).optional(),
    fields: strings.optional(),
    driveId: string.optional(),
    corpora: z.enum(['user', 'drive', 'allDrives']).optional(),
  }).optional()),
});

const driveSearchSchema = z.object({
  ...emailShape,
  options: z.union([z.object({
    fullText: string.optional(),
    mimeType: string.optional(),
    folderId: string.optional(),
    trashed: boolean.optional(),
    query: string.optional(),
    pageSize: number.optional(),
    pageToken: string.optional(),
    driveId: string.optional(),
    corpora: z.enum(['user', 'drive', 'allDrives']).optional(),
  }), arraySchema]),
});

const listSharedDrivesSchema = aliased(z.object({
  ...emailShape,
  page_size: number.optional(),
  page_token: string.optional(),
}), { page_size: 'pageSize', page_token: 'pageToken' });

const driveUploadSchema = z.object({
  ...emailShape,
  options: z.object({
    name: string,
    content: string,
    mimeType: string.optional(),
    parents: strings.optional(),
  }),
});

const driveDownloadSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  mime_type: string.optional(),
}), { file_id: 'fileId', mime_type: 'mimeType' });

const driveFolderSchema = aliased(z.object({
  ...emailShape,
  name: string,
  parent_id: string.optional(),
}), { parent_id: 'parentId' });

const drivePermissionSchema = z.object({
  ...emailShape,
  options: z.object({
    fileId: string,
    role: z.enum(['owner', 'organizer', 'fileOrganizer', 'writer', 'commenter', 'reader']),
    type: z.enum(['user', 'group', 'domain', 'anyone']),
    emailAddress: string.optional(),
    domain: string.optional(),
    allowFileDiscovery: boolean.optional(),
  }),
});

const driveFileIdSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
}), { file_id: 'fileId' });

const driveCopySchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  name: string.optional(),
  parent_id: string.optional(),
}), { file_id: 'fileId', parent_id: 'parentId' });

const driveMoveSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  new_parent_id: string,
  remove_from_parents: string.optional(),
}), { file_id: 'fileId', new_parent_id: 'newParentId', remove_from_parents: 'removeFromParents' });

const driveDownloadRevisionSchema = aliased(z.object({
  ...emailShape,
  file_id: string,
  revision_id: string,
}), { file_id: 'fileId', revision_id: 'revisionId' });

export function registerDrive(register: RegisterTool): void {
  register('list_drive_files', driveFileListSchema, driveListMessage, handleListDriveFiles);
  register('search_drive_files', driveSearchSchema,
    'Invalid search parameters. Required: email, options',
    handleSearchDriveFiles);
  register('list_shared_drives', listSharedDrivesSchema,
    'Invalid list shared drives parameters - page_size must be a number and page_token a string when provided',
    handleListSharedDrives);
  register('upload_drive_file', driveUploadSchema,
    'Invalid upload parameters. Required: email, options.name, options.content',
    handleUploadDriveFile);
  register('download_drive_file', driveDownloadSchema,
    'Invalid download parameters. Required: email, file_id',
    handleDownloadDriveFile);
  register('create_drive_folder', driveFolderSchema,
    'Invalid folder parameters. Required: email, name',
    handleCreateDriveFolder);
  register('update_drive_permissions', drivePermissionSchema,
    'Invalid permission parameters. Required: email, options.fileId, options.role, options.type',
    handleUpdateDrivePermissions);
  register('delete_drive_file', driveFileIdSchema,
    'Invalid delete parameters. Required: email, file_id',
    handleDeleteDriveFile);
  register('copy_drive_file', driveCopySchema, 'Invalid copy parameters. Required: file_id', handleCopyDriveFile);
  register('move_drive_file', driveMoveSchema,
    'Invalid move parameters. Required: file_id, new_parent_id',
    handleMoveDriveFile);
  register('trash_drive_file', driveFileIdSchema,
    'Invalid trash/untrash parameters. Required: file_id',
    handleTrashDriveFile);
  register('untrash_drive_file', driveFileIdSchema,
    'Invalid trash/untrash parameters. Required: file_id',
    handleUntrashDriveFile);
  register('list_file_revisions', driveFileIdSchema,
    'Invalid revisions parameters. Required: file_id',
    handleListFileRevisions);
  register('download_file_revision', driveDownloadRevisionSchema,
    'Invalid download revision parameters. Required: file_id, revision_id',
    handleDownloadFileRevision);
  register('query_drive_activity', baseSchema, baseMessage, handleQueryDriveActivity);
}
