import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callGraph, callGraphPerRequest } from './client.js';
import { errorResponse, successJson, withErrorHandling } from './utils.js';
import {
  copyFile,
  createFolder,
  deleteFile,
  downloadFile,
  getFile,
  getRecent,
  getShared,
  inviteToFile,
  listFileActivities,
  listFilePermissions,
  listFiles,
  listFileVersions,
  moveFile,
  readDocument,
  readTextFile,
  restoreFileVersion,
  revokeFilePermission,
  searchFiles,
  shareFile,
  uploadFile,
} from './files.js';

const LinkTypeEnum = z.enum(['view', 'edit']);
const LinkScopeEnum = z.enum(['anonymous', 'organization']);

export function registerFilesTools(server: McpServer): void {
  // ---------------------------------------------------------------------
  // list_files
  // ---------------------------------------------------------------------
  server.registerTool(
    'list_files',
    {
      description: 'List files and folders in OneDrive. Defaults to root folder.',
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe('Folder path (plain names, not URL-encoded; e.g., "/Documents") or item ID'),
        top: z.number().int().positive().optional().describe('Max items to return (default: 50)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      const result = await callGraph(extra, (c, signal) =>
        listFiles(c, { path: args.path, top: args.top }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // get_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'get_file',
    {
      description: 'Get metadata for a specific file or folder.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path (plain names, not URL-encoded) or item ID'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file path or ID). Example: { "path": "/Documents/report.docx" } or { "path": "01ABC123xyz" }. Use list_files to browse files.',
          action_required: 'Provide the file path or item ID.',
          next_step: 'list_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        getFile(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // download_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'download_file',
    {
      description:
        'Get a temporary download link for a file. Anyone who has the link can download the file without signing in, for a short time, so do not share it or show it to anyone beyond what the user asked for. The file itself is not changed.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path (plain names, not URL-encoded) or item ID'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file to download). Example: { "path": "/Documents/report.pdf" }. Returns a temporary download link that works without sign-in.',
          action_required: 'Provide the file path or item ID.',
          next_step: 'list_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        downloadFile(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // search_files
  // ---------------------------------------------------------------------
  server.registerTool(
    'search_files',
    {
      description: 'Search for files in OneDrive by name or content.',
      inputSchema: z.object({
        query: z.string().optional().describe('Search query'),
        top: z.number().int().positive().optional().describe('Max results (default: 25)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.query) {
        return errorResponse({
          error:
            'Missing required parameter: "query" (search text). Example: { "query": "quarterly report", "top": 20 }',
          action_required: 'Provide a non-empty query string.',
          next_step: 'search_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        searchFiles(c, { query: args.query!, top: args.top }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // upload_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'upload_file',
    {
      description:
        'Upload a file to OneDrive at the given path. If a file already exists there it is replaced; OneDrive normally keeps the old content in its version history (see list_file_versions). Anyone the destination folder is shared with can see the file. Text content, or binary content as base64; uploads over 4MB go through a resumable upload session, so the only size limit is the one OneDrive sets per file.',
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe('Destination path including filename (plain names, not URL-encoded; e.g., "/Documents/note.txt")'),
        content: z
          .string()
          .optional()
          .describe('File content (text, or base64 when encoding is "base64")'),
        encoding: z
          .enum(['utf8', 'base64'])
          .optional()
          .describe('Content encoding (default: utf8). Use "base64" for binary files.'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path || !args.content) {
        return errorResponse({
          error:
            'Missing required parameters: "path" (destination path) and "content" (file content). Example: { "path": "/Documents/notes.txt", "content": "File content here..." }',
          action_required: 'Provide both path and content fields.',
          next_step: 'upload_file',
        });
      }
      const result = await callGraphPerRequest(extra, (c, nextSignal) =>
        uploadFile(
          c,
          { path: args.path!, content: args.content!, encoding: args.encoding },
          nextSignal,
        ),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // create_folder
  // ---------------------------------------------------------------------
  server.registerTool(
    'create_folder',
    {
      description:
        'Create a new folder in OneDrive. Fails if something with that name already exists there; nothing is replaced. Anyone the parent folder is shared with can see it. It can be removed with delete_file.',
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe('Full path for new folder (plain names, not URL-encoded; e.g., "/Documents/NewFolder")'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (folder path to create). Example: { "path": "/Documents/ProjectFiles" }',
          action_required: 'Provide the new folder path.',
          next_step: 'create_folder',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        createFolder(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // delete_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'delete_file',
    {
      description:
        'Delete a file or folder (and everything in it) from OneDrive. It moves to the OneDrive recycle bin, where it can be restored for a limited time; people it was shared with lose access.',
      inputSchema: z.object({
        path: z.string().optional().describe('File/folder path (plain names, not URL-encoded) or item ID'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file/folder to delete). Example: { "path": "/Documents/old-file.txt" }. WARNING: this deletes the item; it moves to the OneDrive recycle bin, where it can be restored for a limited time.',
          action_required: 'Provide the path or item ID to delete.',
          next_step: 'list_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        deleteFile(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // move_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'move_file',
    {
      description:
        'Move a file or folder to a new folder, optionally renaming it. Who can see it may change: it takes on the sharing of its new folder. It can be moved back.',
      inputSchema: z.object({
        sourcePath: z.string().optional().describe('Current file/folder path (plain names, not URL-encoded) or ID'),
        destinationPath: z.string().optional().describe('New parent folder path (plain names, not URL-encoded)'),
        newName: z.string().optional().describe('Optional new name'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.sourcePath || !args.destinationPath) {
        return errorResponse({
          error:
            'Missing required parameters: "sourcePath" and "destinationPath". Example: { "sourcePath": "/Documents/file.txt", "destinationPath": "/Archive", "newName": "archived-file.txt" }',
          action_required: 'Provide both sourcePath and destinationPath.',
          next_step: 'move_file',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        moveFile(
          c,
          {
            sourcePath: args.sourcePath!,
            destinationPath: args.destinationPath!,
            newName: args.newName,
          },
          signal,
        ),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // copy_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'copy_file',
    {
      description:
        'Copy a file or folder into another folder, optionally under a new name. The original is not changed. The copy runs in the background and appears shortly; anyone the destination folder is shared with can see it. It can be removed with delete_file once it has appeared.',
      inputSchema: z.object({
        sourcePath: z.string().optional().describe('Current file/folder path (plain names, not URL-encoded) or ID'),
        destinationPath: z.string().optional().describe('Destination folder path (plain names, not URL-encoded)'),
        newName: z.string().optional().describe('Optional new name'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.sourcePath || !args.destinationPath) {
        return errorResponse({
          error:
            'Missing required parameters: "sourcePath" and "destinationPath". Example: { "sourcePath": "/Documents/template.docx", "destinationPath": "/Projects", "newName": "project-doc.docx" }',
          action_required: 'Provide both sourcePath and destinationPath.',
          next_step: 'copy_file',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        copyFile(
          c,
          {
            sourcePath: args.sourcePath!,
            destinationPath: args.destinationPath!,
            newName: args.newName,
          },
          signal,
        ),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // get_recent
  // ---------------------------------------------------------------------
  server.registerTool(
    'get_recent',
    {
      description: 'Get recently accessed files.',
      inputSchema: z.object({
        top: z.number().int().positive().optional().describe('Max items (default: 25)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      const result = await callGraph(extra, (c, signal) =>
        getRecent(c, { top: args.top }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // get_shared
  // ---------------------------------------------------------------------
  server.registerTool(
    'get_shared',
    {
      description: 'Get files shared with you by others.',
      inputSchema: z.object({
        top: z.number().int().positive().optional().describe('Max items (default: 25)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      const result = await callGraph(extra, (c, signal) =>
        getShared(c, { top: args.top }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // share_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'share_file',
    {
      description:
        'Create a sharing link for a file or folder. By default anyone in the user\'s organization who has the link can view it; scope "anonymous" lets anyone with the link open it without signing in, and type "edit" lets them change it. The link works until it is removed (see revoke_file_permission) or until it expires under the organization\'s sharing policy.',
      inputSchema: z.object({
        path: z.string().optional().describe('File/folder path (plain names, not URL-encoded) or ID'),
        type: LinkTypeEnum.optional().describe('Link type: "view" or "edit" (default: view)'),
        scope: LinkScopeEnum.optional().describe(
          'Who can use the link: "organization" (anyone in the organization who has it) or "anonymous" (anyone who has it, no sign-in). Default: organization',
        ),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file/folder to share). Example: { "path": "/Documents/report.pdf", "type": "view", "scope": "organization" }',
          action_required: 'Provide the file path or item ID to share.',
          next_step: 'share_file',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        shareFile(c, { path: args.path!, type: args.type, scope: args.scope }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // read_text_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'read_text_file',
    {
      description: 'Read the contents of a text file directly.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path (plain names, not URL-encoded) or ID'),
        maxSize: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max bytes to read (default: 100KB)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (text file to read). Example: { "path": "/Documents/notes.txt", "maxSize": 102400 }. Only works with text files (txt, md, json, etc.).',
          action_required: 'Provide the file path or item ID to read.',
          next_step: 'list_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        readTextFile(c, { path: args.path!, maxSize: args.maxSize }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // invite_to_file
  // ---------------------------------------------------------------------
  server.registerTool(
    'invite_to_file',
    {
      description:
        'Share a file or folder with specific people by email, giving them read or write access straight away; they must sign in to open it. They are emailed about it only when sendInvitation is true. Access can be removed later with revoke_file_permission.',
      inputSchema: z.object({
        path: z.string().optional().describe('File/folder path (plain names, not URL-encoded) or item ID'),
        recipients: z
          .array(z.string().email())
          .min(1)
          .optional()
          .describe('Email addresses to share with'),
        role: z
          .enum(['read', 'write'])
          .optional()
          .describe('Permission to grant (default: read)'),
        message: z
          .string()
          .optional()
          .describe('Optional note included in the sharing invitation'),
        sendInvitation: z
          .boolean()
          .optional()
          .describe('Email the recipients about the share (default: false)'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path || !args.recipients?.length) {
        return errorResponse({
          error:
            'Missing required parameters: "path" (file/folder to share) and "recipients" (email addresses). Example: { "path": "/Documents/report.pdf", "recipients": ["jane@example.com"], "role": "read" }',
          action_required: 'Provide the file path or item ID and at least one recipient email.',
          next_step: 'invite_to_file',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        inviteToFile(
          c,
          {
            path: args.path!,
            recipients: args.recipients!,
            role: args.role,
            message: args.message,
            sendInvitation: args.sendInvitation,
          },
          signal,
        ),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // list_file_permissions
  // ---------------------------------------------------------------------
  server.registerTool(
    'list_file_permissions',
    {
      description: 'List the sharing permissions granted on a file or folder.',
      inputSchema: z.object({
        path: z.string().optional().describe('File/folder path (plain names, not URL-encoded) or item ID'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file/folder to inspect). Example: { "path": "/Documents/report.pdf" }',
          action_required: 'Provide the file path or item ID.',
          next_step: 'list_file_permissions',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        listFilePermissions(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // revoke_file_permission
  // ---------------------------------------------------------------------
  server.registerTool(
    'revoke_file_permission',
    {
      description:
        'Remove a sharing permission from a file or folder. Access through that one permission ends straight away and nobody is notified; people may keep access through another link, a group or an inherited permission; a removed link cannot be brought back, only replaced by a new one. Use list_file_permissions to find the permission ID.',
      inputSchema: z.object({
        path: z.string().optional().describe('File/folder path (plain names, not URL-encoded) or item ID'),
        permissionId: z
          .string()
          .optional()
          .describe('Permission ID from list_file_permissions'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path || !args.permissionId) {
        return errorResponse({
          error:
            'Missing required parameters: "path" (file/folder) and "permissionId". Example: { "path": "/Documents/report.pdf", "permissionId": "perm-123" }. Use list_file_permissions to find permission IDs.',
          action_required: 'Provide both the file path or item ID and the permission ID.',
          next_step: 'list_file_permissions',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        revokeFilePermission(
          c,
          { path: args.path!, permissionId: args.permissionId! },
          signal,
        ),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // list_file_versions
  // ---------------------------------------------------------------------
  server.registerTool(
    'list_file_versions',
    {
      description: 'List the version history of a file.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path (plain names, not URL-encoded) or item ID'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (file to inspect). Example: { "path": "/Documents/report.docx" }',
          action_required: 'Provide the file path or item ID.',
          next_step: 'list_file_versions',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        listFileVersions(c, { path: args.path! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // restore_file_version
  // ---------------------------------------------------------------------
  server.registerTool(
    'restore_file_version',
    {
      description:
        'Restore a previous version of a file, replacing the current content for everyone who can open it. The content being replaced is kept as a version, so this can be undone by restoring that one. Use list_file_versions to find the version ID.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path (plain names, not URL-encoded) or item ID'),
        versionId: z
          .string()
          .optional()
          .describe('Version ID from list_file_versions'),
      }).shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path || !args.versionId) {
        return errorResponse({
          error:
            'Missing required parameters: "path" (file) and "versionId". Example: { "path": "/Documents/report.docx", "versionId": "3.0" }. Use list_file_versions to find version IDs. WARNING: This replaces the current file content.',
          action_required: 'Provide both the file path or item ID and the version ID.',
          next_step: 'list_file_versions',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        restoreFileVersion(c, { path: args.path!, versionId: args.versionId! }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // list_file_activities
  // ---------------------------------------------------------------------
  server.registerTool(
    'list_file_activities',
    {
      description:
        'List recent activity in your OneDrive, or on a specific file or folder when a path is given. Requires OneDrive for Business or SharePoint; personal OneDrive accounts do not expose activity history.',
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe('File/folder path (plain names, not URL-encoded) or item ID (omit for drive-wide activity)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      const result = await callGraph(extra, (c, signal) =>
        listFileActivities(c, { path: args.path }, signal),
      );
      return successJson(result);
    }),
  );

  // ---------------------------------------------------------------------
  // read_document
  // ---------------------------------------------------------------------
  server.registerTool(
    'read_document',
    {
      description:
        'Extract the text of a Word (.docx) or PowerPoint (.pptx) document directly, without downloading it. Use read_text_file for plain-text files.',
      inputSchema: z.object({
        path: z.string().optional().describe('Document path (plain names, not URL-encoded) or item ID'),
        maxSize: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max file bytes to download (default: 20MB)'),
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max extracted characters to return (default: 100000)'),
      }).shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      if (!args.path) {
        return errorResponse({
          error:
            'Missing required parameter: "path" (document to read). Example: { "path": "/Documents/report.docx" }. Works with .docx and .pptx files.',
          action_required: 'Provide the document path or item ID.',
          next_step: 'list_files',
        });
      }
      const result = await callGraph(extra, (c, signal) =>
        readDocument(
          c,
          { path: args.path!, maxSize: args.maxSize, maxChars: args.maxChars },
          signal,
        ),
      );
      return successJson(result);
    }),
  );
}
