import { google } from 'googleapis';
import { BaseGoogleService } from '../../services/base/BaseGoogleService.js';
import { DriveOperationResult, FileDownloadOptions, FileListOptions, FileSearchOptions, FileUploadOptions, PermissionOptions, SharedDriveListOptions } from './types.js';
import { Readable } from 'stream';
import { DRIVE_SCOPES } from './scopes.js';
import { GaxiosResponse } from 'gaxios';
import { extractHttpStatus } from '../../utils/apiError.js';
import { errorText, markMayHaveWritten, preserveGoogleRetryDecision, rateLimitReason, requestMayHaveRun } from '../../utils/google-retry.js';

const MAX_INLINE_BINARY_BYTES = 500 * 1024; // 500KB

/** A 403 caused by a missing OAuth scope (not by the file's sharing settings). */
const INSUFFICIENT_SCOPE = /insufficient.*scope|insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;

function isInsufficientScopeError(error: unknown): boolean {
  return INSUFFICIENT_SCOPE.test(errorText(error));
}

/** A Drive rate limit hit while checking file access. Carries the HTTP status so error descriptions keep it. */
class DriveRateLimitError extends Error {
  constructor(readonly status: number, reason: string, options: { cause: unknown }) {
    super(`Google rate limit reached while checking access to a linked file (${reason}); try again shortly`, options);
    this.name = 'DriveRateLimitError';
  }
}

const TEXT_APPLICATION_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
  'application/csv',
  'application/sql',
  'application/graphql',
  'application/x-sh',
  'application/xhtml+xml',
  'application/x-httpd-php',
]);

function isTextMimeType(mime: string): boolean {
  if (mime.startsWith('text/')) return true;
  if (TEXT_APPLICATION_TYPES.has(mime)) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml') || mime.endsWith('+yaml')) return true;
  return false;
}

function decodeContent(data: Uint8Array, mimeType: string): { content: string; encoding: 'text' | 'base64' } {
  if (isTextMimeType(mimeType)) {
    return { content: new TextDecoder().decode(data), encoding: 'text' };
  }
  return { content: Buffer.from(data).toString('base64'), encoding: 'base64' };
}

/**
 * Escape single quotes in Drive query values to prevent injection.
 */
function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Drive's own `orderBy` is a comma-separated string; callers may pass that
 * string or an array of keys. Returns undefined when nothing usable is left.
 */
export function normalizeOrderBy(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  const joined = Array.isArray(value) ? value.join(',') : value;
  const trimmed = joined.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Google sends these marks of an incomplete list only when asked, so a caller's own fields get them too. */
function fileListFields(fields?: string[]): string {
  const selected = fields?.join(',') || 'files(id, name, mimeType, modifiedTime, size)';
  const asked = selected.split(',').map(field => field.trim());
  const marks = asked.includes('*') ? [] : ['nextPageToken', 'incompleteSearch'].filter(mark => !asked.includes(mark));
  return [...marks, selected].join(',');
}

export class DriveService extends BaseGoogleService<ReturnType<typeof google.drive>> {
  private initialized = false;

  constructor() {
    super({
      serviceName: 'Google Drive',
      version: 'v3'
    });
  }

  /**
   * Initialize the Drive service and all dependencies
   */
  public async initialize(): Promise<void> {
    try {
      await super.initialize();
      this.initialized = true;
    } catch (error) {
      throw this.handleError(error, 'Failed to initialize Drive service');
    }
  }

  /**
   * Ensure the Drive service is initialized
   */
  public async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
  }

  /**
   * Check if the service is initialized
   */
  private checkInitialized(): void {
    if (!this.initialized) {
      throw this.handleError(
        new Error('Drive service not initialized'),
        'Please ensure the service is initialized before use'
      );
    }
  }

  async listFiles(email: string, options: FileListOptions = {}): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      this.checkInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.READONLY]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const query = [];
      if (options.folderId) {
        const safeFolderId = escapeDriveQueryValue(options.folderId);
        query.push(`'${safeFolderId}' in parents`);
      }
      if (options.query) {
        query.push(options.query);
      }

      const response = await client.files.list({
        q: query.join(' and ') || undefined,
        pageSize: options.pageSize,
        pageToken: options.pageToken,
        orderBy: normalizeOrderBy(options.orderBy),
        fields: fileListFields(options.fields),
        // Google rejects driveId unless corpora is 'drive', so force the pairing.
        driveId: options.driveId || undefined,
        corpora: options.driveId ? 'drive' : options.corpora,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to list Drive files');
    }
  }

  /**
   * Whether the account can open a file. Used before inserting a smart chip:
   * the Docs API fails a whole batch for a chip the caller can't open. A 404
   * or a plain permission 403 means "no"; a 403 for a missing OAuth scope, an
   * auth handoff or any other failure is rethrown, so a scope or sign-in
   * problem is never mistaken for "can't open this file". A rate limit (a 429,
   * or a 403 with a quota reason) throws a DriveRateLimitError: the copy stops
   * before writing anything instead of turning an openable chip into a link.
   */
  async checkFileAccess(email: string, fileId: string): Promise<boolean> {
    await this.ensureInitialized();
    this.checkInitialized();
    await this.validateScopes(email, [DRIVE_SCOPES.READONLY]);
    const client = await this.getAuthenticatedClient(
      email,
      (auth) => google.drive({ version: 'v3', auth })
    );
    try {
      await client.files.get({ fileId, fields: 'id', supportsAllDrives: true });
      return true;
    } catch (error) {
      const status = extractHttpStatus(error);
      const limited = rateLimitReason(error, status);
      if (limited && status !== undefined) throw new DriveRateLimitError(status, limited, { cause: error });
      if (status === 404) return false;
      if (status === 403 && !isInsufficientScopeError(error)) return false;
      // Rethrown as is: the copy reports the Google message and status, and
      // auth-handoff errors keep their reconnect signal.
      throw error;
    }
  }

  async listSharedDrives(email: string, options: SharedDriveListOptions = {}): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      this.checkInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.READONLY]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.drives.list({
        pageSize: options.pageSize,
        pageToken: options.pageToken,
        fields: 'drives(id, name, createdTime), nextPageToken',
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to list shared drives');
    }
  }

  async uploadFile(email: string, options: FileUploadOptions): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const contentBuffer = Buffer.from(options.content);
      const media = {
        mimeType: options.mimeType || 'application/octet-stream',
        body: Readable.from([contentBuffer]),
      };

      const response = await client.files.create({
        requestBody: {
          name: options.name,
          mimeType: options.mimeType,
          parents: options.parents,
        },
        media,
        fields: 'id, name, mimeType, webViewLink',
        supportsAllDrives: true,
      }).catch((error: unknown) => {
        // With no answer from Google (a dropped connection) or a server error, the file may be in Drive.
        if (requestMayHaveRun(error)) markMayHaveWritten(error as object);
        throw error;
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw preserveGoogleRetryDecision(this.handleError(error, 'Failed to upload Drive file'), error);
    }
  }

  async getFileMetadata(email: string, fileId: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      // Google's files.get also accepts drive.file, for files the app can open; Google enforces which.
      await this.validateScopes(email, [DRIVE_SCOPES.READONLY, DRIVE_SCOPES.FILE], { anyOf: true });
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.files.get({
        fileId,
        fields: 'id, name, mimeType, webViewLink',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to read Drive file metadata');
    }
  }

  async downloadFile(email: string, options: FileDownloadOptions): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.READONLY]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const file = await client.files.get({
        fileId: options.fileId,
        fields: 'name,mimeType',
        supportsAllDrives: true,
      });

      const fileName = file.data.name || options.fileId;

      // Handle Google Workspace files (export to requested or default format)
      if (file.data.mimeType?.startsWith('application/vnd.google-apps')) {
        let exportMimeType = options.mimeType || 'text/plain';
        
        if (!options.mimeType) {
          switch (file.data.mimeType) {
            case 'application/vnd.google-apps.document':
              exportMimeType = 'text/markdown';
              break;
            case 'application/vnd.google-apps.spreadsheet':
              exportMimeType = 'text/csv';
              break;
            case 'application/vnd.google-apps.presentation':
              exportMimeType = 'text/plain';
              break;
            case 'application/vnd.google-apps.drawing':
              exportMimeType = 'image/png';
              break;
          }
        }

        // Note: files.export does NOT accept supportsAllDrives — Workspace export
        // only applies to native Google Docs/Sheets/Slides, and the parent file.get
        // above already used supportsAllDrives so we know the file is accessible.
        const response = await client.files.export({
          fileId: options.fileId,
          mimeType: exportMimeType,
        }, {
          responseType: 'arraybuffer'
        }) as unknown as GaxiosResponse<Uint8Array>;

        if (!isTextMimeType(exportMimeType) && response.data.byteLength > MAX_INLINE_BINARY_BYTES) {
          return {
            success: true,
            fileName,
            mimeType: exportMimeType,
            encoding: 'base64',
            data: null,
            error: `File too large for inline content (${response.data.byteLength} bytes). Export as a text format instead.`,
          };
        }

        const { content, encoding } = decodeContent(response.data, exportMimeType);
        return { success: true, data: content, mimeType: exportMimeType, encoding, fileName };
      }

      // Regular files
      const nativeMime = file.data.mimeType || 'application/octet-stream';
      const response = await client.files.get({
        fileId: options.fileId,
        alt: 'media',
        supportsAllDrives: true,
      }, {
        responseType: 'arraybuffer'
      }) as unknown as GaxiosResponse<Uint8Array>;

      if (!isTextMimeType(nativeMime) && response.data.byteLength > MAX_INLINE_BINARY_BYTES) {
        return {
          success: true,
          fileName,
          mimeType: nativeMime,
          encoding: 'base64',
          data: null,
          error: `Binary file too large for inline content (${response.data.byteLength} bytes).`,
        };
      }

      const { content, encoding } = decodeContent(response.data, nativeMime);
      return { success: true, data: content, mimeType: nativeMime, encoding, fileName };
    } catch (error) {
      throw this.handleError(error, 'Failed to download Drive file');
    }
  }

  async createFolder(email: string, name: string, parentId?: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.files.create({
        requestBody: {
          name,
          mimeType: 'application/vnd.google-apps.folder',
          parents: parentId ? [parentId] : undefined,
        },
        fields: 'id, name, mimeType, webViewLink',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to create Drive folder');
    }
  }

  async searchFiles(email: string, options: FileSearchOptions): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.READONLY]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const query = [];
      
      if (options.fullText) {
        const escapedQuery = escapeDriveQueryValue(options.fullText);
        query.push(`fullText contains '${escapedQuery}'`);
      }
      if (options.mimeType) {
        const safeMimeType = escapeDriveQueryValue(options.mimeType);
        query.push(`mimeType = '${safeMimeType}'`);
      }
      if (options.folderId) {
        const safeFolderId = escapeDriveQueryValue(options.folderId);
        query.push(`'${safeFolderId}' in parents`);
      }
      if (options.trashed !== undefined) {
        query.push(`trashed = ${options.trashed}`);
      }
      if (options.query) {
        query.push(options.query);
      }

      const response = await client.files.list({
        q: query.join(' and ') || undefined,
        pageSize: options.pageSize,
        pageToken: options.pageToken,
        orderBy: normalizeOrderBy(options.orderBy),
        fields: fileListFields(options.fields),
        // Google rejects driveId unless corpora is 'drive', so force the pairing.
        driveId: options.driveId || undefined,
        corpora: options.driveId ? 'drive' : options.corpora,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to search Drive files');
    }
  }

  async updatePermissions(email: string, options: PermissionOptions): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.permissions.create({
        fileId: options.fileId,
        requestBody: {
          role: options.role,
          type: options.type,
          emailAddress: options.emailAddress,
          domain: options.domain,
          allowFileDiscovery: options.allowFileDiscovery,
        },
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to update Drive permissions');
    }
  }

  async deleteFile(email: string, fileId: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      await client.files.delete({
        fileId,
        supportsAllDrives: true,
      });

      return {
        success: true,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to delete Drive file');
    }
  }

  async copyFile(email: string, fileId: string, name?: string, parentId?: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.files.copy({
        fileId,
        requestBody: {
          name,
          parents: parentId ? [parentId] : undefined,
        },
        fields: 'id, name, mimeType, webViewLink, parents',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to copy Drive file');
    }
  }

  async moveFile(email: string, fileId: string, newParentId: string, removeFromParents?: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      // If removeFromParents not specified, fetch current parents to do a true "move"
      let parentsToRemove = removeFromParents;
      if (!parentsToRemove) {
        const fileInfo = await client.files.get({
          fileId,
          fields: 'parents',
          supportsAllDrives: true,
        });
        parentsToRemove = fileInfo.data.parents?.join(',') || '';
      }

      const response = await client.files.update({
        fileId,
        addParents: newParentId,
        removeParents: parentsToRemove || undefined,
        fields: 'id, name, mimeType, webViewLink, parents',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to move Drive file');
    }
  }

  async trashFile(email: string, fileId: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.files.update({
        fileId,
        requestBody: {
          trashed: true,
        },
        fields: 'id, name, mimeType, trashed',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to trash Drive file');
    }
  }

  async untrashFile(email: string, fileId: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.files.update({
        fileId,
        requestBody: {
          trashed: false,
        },
        fields: 'id, name, mimeType, trashed, webViewLink, parents',
        supportsAllDrives: true,
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to untrash Drive file');
    }
  }

  // The Drive Revisions API does not accept supportsAllDrives and does not
  // surface revisions for shared-drive files, so revisions.* calls here and in
  // downloadRevision intentionally omit the flag (see CHANGELOG 0.1.3).
  async listRevisions(email: string, fileId: string, pageToken?: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const response = await client.revisions.list({
        fileId,
        pageToken,
        fields: 'nextPageToken, revisions(id, mimeType, modifiedTime, lastModifyingUser, size, keepForever, published)',
      });

      return {
        success: true,
        data: response.data,
      };
    } catch (error) {
      throw this.handleError(error, 'Failed to list Drive file revisions');
    }
  }

  async downloadRevision(email: string, fileId: string, revisionId: string): Promise<DriveOperationResult> {
    try {
      await this.ensureInitialized();
      await this.validateScopes(email, [DRIVE_SCOPES.FILE]);
      const client = await this.getAuthenticatedClient(
        email,
        (auth) => google.drive({ version: 'v3', auth })
      );

      const fileInfo = await client.files.get({
        fileId,
        fields: 'name',
        supportsAllDrives: true,
      });
      const fileName = fileInfo.data.name || fileId;

      const revisionMeta = await client.revisions.get({
        fileId,
        revisionId,
        fields: 'id, mimeType, size',
      });

      const response = await client.revisions.get({
        fileId,
        revisionId,
        alt: 'media',
      }, {
        responseType: 'arraybuffer',
      }) as unknown as GaxiosResponse<Uint8Array>;

      const revMime = revisionMeta.data.mimeType || 'application/octet-stream';

      if (!isTextMimeType(revMime) && response.data.byteLength > MAX_INLINE_BINARY_BYTES) {
        return {
          success: true,
          fileName,
          mimeType: revMime,
          encoding: 'base64',
          data: null,
          error: `Binary revision too large for inline content (${response.data.byteLength} bytes).`,
        };
      }

      const { content, encoding } = decodeContent(response.data, revMime);
      return { success: true, data: content, mimeType: revMime, encoding, fileName };
    } catch (error) {
      throw this.handleError(error, 'Failed to download Drive file revision');
    }
  }
}
