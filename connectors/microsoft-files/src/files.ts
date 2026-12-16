import type { Client, DriveItem } from '@mindstone/mcp-server-microsoft-shared';
import { z } from 'zod';
import { getAccessToken } from './client.js';
import {
  InvalidOfficeDocumentError,
  extractDocxText,
  extractPptxText,
} from './office-text.js';
import { wrapUntrusted } from './untrusted-content.js';
import { validateContentRedirectUrl, validateUploadSessionUrl } from './upload-url.js';
import { FilesBusinessError } from './types.js';
import { graphDrivePath, graphIdSegment, odataStringLiteral } from './graph-request-target.js';

// ---------------------------------------------------------------------------
// Formatting helpers (ported 1:1 from bundled microsoft-files)
// ---------------------------------------------------------------------------

function formatSize(bytes?: number): string {
  if (!bytes) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatItem(item: DriveItem, sourceTool: string) {
  return {
    id: item.id,
    name: wrapUntrusted(item.name, `microsoft-files:${sourceTool}:name`),
    type: item.folder ? 'folder' : 'file',
    size: formatSize(item.size),
    mimeType: item.file?.mimeType,
    createdAt: item.createdDateTime,
    modifiedAt: item.lastModifiedDateTime,
    webUrl: item.webUrl,
    childCount: item.folder?.childCount,
    path: wrapUntrusted(item.parentReference?.path, `microsoft-files:${sourceTool}:path`),
  };
}

/**
 * A drive item addressed by path (`/Folder/file.txt`) or by item ID. A path
 * is checked and encoded per segment; with a suffix it is closed with `:` so
 * Graph reads the suffix as a segment after the item, not part of its name.
 * The drive root (`/`) maps to `/me/drive/root`.
 */
function buildDriveItemEndpoint(path: string, suffix = '', field = 'path'): string {
  if (path.startsWith('/')) {
    const drivePath = graphDrivePath(path, field, 'list_files');
    if (drivePath === '') return `/me/drive/root${suffix}`;
    return suffix ? `/me/drive/root:${drivePath}:${suffix}` : `/me/drive/root:${drivePath}`;
  }
  return `/me/drive/items/${graphIdSegment(path, field, 'list_files')}${suffix}`;
}

/** A drive path that must name an item below the root (upload targets). */
function nonRootDrivePath(path: string, nextStep: string): string {
  const drivePath = graphDrivePath(path, 'path', nextStep);
  if (drivePath === '') {
    throw new FilesBusinessError('"path" must name a file, not the drive root.', nextStep);
  }
  return drivePath;
}

/**
 * Fail-closed guard for numeric limits. The tool input schemas already reject
 * non-positive/non-integer values, but these functions are also reachable
 * directly, and an invalid limit must be rejected BEFORE any network call —
 * never discovered indirectly after a fetch.
 */
function assertPositiveIntegerLimit(
  value: number | undefined,
  name: string,
  nextStep: string,
): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new FilesBusinessError(
      `"${name}" must be a positive integer. Got: ${String(value)}`,
      nextStep,
    );
  }
}

// Payloads up to 4 MiB go in one simple PUT /content; larger ones go through
// a resumable upload session. Graph requires each session chunk to be a
// multiple of 320 KiB and under 60 MiB.
const SIMPLE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 10 * 320 * 1024;

// The largest upload is set by MCP, not OneDrive: the whole upload_file request,
// content included, is one MCP message, and the MCP SDK's stdio transport (in
// this connector and in the hosts that relay to it) refuses a message over
// 10 MiB and closes the connection. A request that big never reaches this code,
// so there is nothing to refuse here; the tool description states the ceiling.
// Kept as our own constant because older SDK versions in our semver range do
// not export theirs; a test checks the two agree.
export const MCP_MESSAGE_MAX_BYTES = 10 * 1024 * 1024;
// Room for the rest of the request: the JSON-RPC envelope, path and metadata.
const UPLOAD_REQUEST_OVERHEAD_BYTES = 64 * 1024;
/** Largest text content (plain text; quotes, backslashes and control characters take more once JSON-escaped). */
export const UPLOAD_TEXT_MAX_BYTES = MCP_MESSAGE_MAX_BYTES - UPLOAD_REQUEST_OVERHEAD_BYTES;
/** Largest binary file: base64 makes it a third larger on the wire. */
export const UPLOAD_BINARY_MAX_BYTES = Math.floor(UPLOAD_TEXT_MAX_BYTES / 4) * 3;

function formatMegabytes(bytes: number): string {
  return `${Math.floor((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

export const UPLOAD_SIZE_DESCRIPTION =
  `The whole request travels as one MCP message of at most ${formatMegabytes(MCP_MESSAGE_MAX_BYTES)}, so content can be up to about ` +
  `${formatMegabytes(UPLOAD_TEXT_MAX_BYTES)} of plain text (less when it has many line breaks, quotes or backslashes, which take two bytes each in the message) ` +
  `or ${formatMegabytes(UPLOAD_BINARY_MAX_BYTES)} of binary (base64 adds a third); ` +
  'uploads over 4 MB go through a resumable upload session. For a larger file, ask the user to upload it in OneDrive directly.';

// A regex like /^(?:[A-Za-z0-9+/]{4})*...$/ overflows V8's regexp stack on
// multi-MB inputs, so validate base64 with a plain linear scan instead.
function isValidBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isAlphabet =
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      (code >= 48 && code <= 57) || // 0-9
      code === 43 || // +
      code === 47; // /
    if (isAlphabet) continue;
    // '=' padding only as the final one or two characters
    if (code === 61 && i >= value.length - 2) continue;
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Graph response schemas — validate external payloads at the boundary instead
// of casting. `.passthrough()` keeps forward-compatible extra fields.
// ---------------------------------------------------------------------------

const GraphIdentitySchema = z
  .object({
    id: z.string().optional(),
    displayName: z.string().optional(),
    email: z.string().optional(),
  })
  .passthrough();

const GraphPermissionSchema = z
  .object({
    id: z.string(),
    roles: z.array(z.string()).optional(),
    link: z
      .object({
        type: z.string().optional(),
        scope: z.string().optional(),
        webUrl: z.string().optional(),
      })
      .passthrough()
      .optional(),
    grantedToIdentities: z
      .array(z.object({ user: GraphIdentitySchema.optional() }).passthrough())
      .optional(),
    invitation: z.object({ email: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

const GraphPermissionListSchema = z
  .object({
    value: z.array(GraphPermissionSchema),
    '@odata.nextLink': z.string().optional(),
  })
  .passthrough();

const GraphDriveItemVersionSchema = z
  .object({
    id: z.string(),
    lastModifiedDateTime: z.string().optional(),
    size: z.number().optional(),
    lastModifiedBy: z
      .object({ user: GraphIdentitySchema.optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const GraphDriveItemVersionListSchema = z
  .object({
    value: z.array(GraphDriveItemVersionSchema),
    '@odata.nextLink': z.string().optional(),
  })
  .passthrough();

const GraphItemActivitySchema = z
  .object({
    id: z.string(),
    activityDateTime: z.string().optional(),
    actor: z
      .object({
        user: GraphIdentitySchema.optional(),
        application: GraphIdentitySchema.optional(),
      })
      .passthrough()
      .optional(),
    // v1.0 exposes `access`; older OneDrive payloads carry the legacy
    // itemActionSet under `action`. Both are open bags — presence of a key
    // marks that action type.
    access: z.record(z.unknown()).optional(),
    action: z.record(z.unknown()).optional(),
    driveItem: z
      .object({ id: z.string().optional(), name: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const GraphItemActivityListSchema = z
  .object({
    value: z.array(GraphItemActivitySchema),
    '@odata.nextLink': z.string().optional(),
  })
  .passthrough();

const GraphUploadedItemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    size: z.number().optional(),
    webUrl: z.string().optional(),
  })
  .passthrough();

const GraphUploadSessionSchema = z
  .object({
    uploadUrl: z.string().url(),
    expirationDateTime: z.string().optional(),
  })
  .passthrough();

const GraphDriveItemContentMetadataSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    size: z.number().optional(),
    file: z.object({ mimeType: z.string().optional() }).passthrough().optional(),
    folder: z.object({ childCount: z.number().optional() }).passthrough().optional(),
  })
  .passthrough();

function formatActivity(
  activity: z.infer<typeof GraphItemActivitySchema>,
  sourceTool: string,
) {
  const actions = [
    ...Object.keys(activity.action ?? {}),
    ...(activity.access ? ['access'] : []),
  ];
  // Everything here is display-only (no tool takes an activity ID or action
  // name back as an argument), so every vendor-derived string is enveloped —
  // including `action` keys, which are open-ended record keys from the wire.
  return {
    id: wrapUntrusted(activity.id, `microsoft-files:${sourceTool}:id`),
    time: wrapUntrusted(activity.activityDateTime, `microsoft-files:${sourceTool}:time`),
    actor: wrapUntrusted(
      activity.actor?.user?.displayName ?? activity.actor?.application?.displayName,
      `microsoft-files:${sourceTool}:actor`,
    ),
    actions: actions.map((action) =>
      wrapUntrusted(action, `microsoft-files:${sourceTool}:action`),
    ),
    item: activity.driveItem
      ? {
          id: wrapUntrusted(activity.driveItem.id, `microsoft-files:${sourceTool}:itemId`),
          name: wrapUntrusted(
            activity.driveItem.name,
            `microsoft-files:${sourceTool}:item`,
          ),
        }
      : undefined,
  };
}

function formatPermission(
  permission: z.infer<typeof GraphPermissionSchema>,
  sourceTool: string,
) {
  return {
    // Structural, NOT enveloped: permission.id round-trips verbatim as the
    // permissionId argument of revoke_file_permission, and link.webUrl is a
    // functional URL the user opens. Enveloping them would break the flow.
    id: permission.id,
    roles: (permission.roles ?? []).map((role) =>
      wrapUntrusted(role, `microsoft-files:${sourceTool}:role`),
    ),
    link: permission.link
      ? {
          type: wrapUntrusted(permission.link.type, `microsoft-files:${sourceTool}:linkType`),
          scope: wrapUntrusted(permission.link.scope, `microsoft-files:${sourceTool}:linkScope`),
          webUrl: permission.link.webUrl,
        }
      : undefined,
    grantedTo: (permission.grantedToIdentities ?? []).map((identity) => ({
      id: wrapUntrusted(identity.user?.id, `microsoft-files:${sourceTool}:userId`),
      displayName: wrapUntrusted(
        identity.user?.displayName,
        `microsoft-files:${sourceTool}:displayName`,
      ),
      email: wrapUntrusted(identity.user?.email, `microsoft-files:${sourceTool}:email`),
    })),
  };
}

// ---------------------------------------------------------------------------
// Tool argument shapes
// ---------------------------------------------------------------------------

export interface ListFilesArgs {
  path?: string;
  top?: number;
}

export interface GetFileArgs {
  path: string;
}

export interface DownloadFileArgs {
  path: string;
}

export interface SearchFilesArgs {
  query: string;
  top?: number;
}

export interface UploadFileArgs {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

export interface CreateFolderArgs {
  path: string;
}

export interface DeleteFileArgs {
  path: string;
}

export interface MoveFileArgs {
  sourcePath: string;
  destinationPath: string;
  newName?: string;
}

export interface CopyFileArgs {
  sourcePath: string;
  destinationPath: string;
  newName?: string;
}

export interface GetRecentArgs {
  top?: number;
}

export interface GetSharedArgs {
  top?: number;
}

export interface ShareFileArgs {
  path: string;
  type?: 'view' | 'edit';
  scope?: 'anonymous' | 'organization';
}

export interface ReadTextFileArgs {
  path: string;
  maxSize?: number;
}

export interface InviteToFileArgs {
  path: string;
  recipients: string[];
  role?: 'read' | 'write';
  message?: string;
  sendInvitation?: boolean;
}

export interface ListFilePermissionsArgs {
  path: string;
}

export interface RevokeFilePermissionArgs {
  path: string;
  permissionId: string;
}

export interface ListFileVersionsArgs {
  path: string;
}

export interface RestoreFileVersionArgs {
  path: string;
  versionId: string;
}

export interface ListFileActivitiesArgs {
  path?: string;
}

export interface ReadDocumentArgs {
  path: string;
  maxSize?: number;
  maxChars?: number;
}

// ---------------------------------------------------------------------------
// Tool functions — 1:1 with the bundled connector. All Graph calls receive
// the composed cancellation signal via `.options({ signal })`.
// ---------------------------------------------------------------------------

export async function listFiles(
  client: Client,
  args: ListFilesArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.top, 'top', 'list_files');
  const top = Math.min(args.top ?? 50, 200);
  let endpoint: string;

  if (args.path) {
    endpoint = buildDriveItemEndpoint(args.path, '/children');
  } else {
    endpoint = '/me/drive/root/children';
  }

  const response = await client
    .api(endpoint)
    .options({ signal })
    .top(top)
    .select('id,name,size,createdDateTime,lastModifiedDateTime,webUrl,folder,file,parentReference')
    .orderby('name')
    .get();

  const items: DriveItem[] = response.value ?? [];

  return {
    count: items.length,
    path: args.path ?? '/',
    items: items.map((item) => formatItem(item, 'list_files')),
  };
}

export async function getFile(
  client: Client,
  args: GetFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path);
  const item = await client
    .api(endpoint)
    .options({ signal })
    .select('id,name,size,createdDateTime,lastModifiedDateTime,webUrl,folder,file,parentReference')
    .get();

  return formatItem(item, 'get_file');
}

export async function downloadFile(
  client: Client,
  args: DownloadFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path);
  const item = await client
    .api(endpoint)
    .options({ signal })
    .select('id,name,@microsoft.graph.downloadUrl')
    .get();

  if (!item['@microsoft.graph.downloadUrl']) {
    throw new FilesBusinessError(
      'Cannot get download URL for this item (may be a folder)',
      'list_files',
    );
  }

  return {
    name: wrapUntrusted(item.name, 'microsoft-files:download_file:name'),
    downloadUrl: item['@microsoft.graph.downloadUrl'],
    note: 'Download URL is valid for a short period',
  };
}

export async function searchFiles(
  client: Client,
  args: SearchFilesArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.top, 'top', 'search_files');
  const top = Math.min(args.top ?? 25, 100);

  const response = await client
    .api(`/me/drive/root/search(q=${odataStringLiteral(args.query)})`)
    .options({ signal })
    .top(top)
    .select('id,name,size,createdDateTime,lastModifiedDateTime,webUrl,folder,file,parentReference')
    .get();

  const items: DriveItem[] = response.value ?? [];

  return {
    query: args.query,
    count: items.length,
    items: items.map((item) => formatItem(item, 'search_files')),
  };
}

export async function uploadFile(
  client: Client,
  args: UploadFileArgs,
  signal: AbortSignal | (() => AbortSignal),
): Promise<unknown> {
  // A function gives each request its own timeout (see callGraphPerRequest).
  const nextSignal = typeof signal === 'function' ? signal : () => signal;
  const encoding = args.encoding ?? 'utf8';
  const drivePath = nonRootDrivePath(args.path, 'upload_file');

  if (encoding === 'base64') {
    if (!isValidBase64(args.content)) {
      throw new FilesBusinessError(
        '"content" is not valid base64. Provide standard base64 (with padding) when encoding is "base64".',
        'upload_file',
      );
    }
    const bytes = Buffer.from(args.content, 'base64');
    const item =
      bytes.length <= SIMPLE_UPLOAD_MAX_BYTES
        ? GraphUploadedItemSchema.parse(
            await client
              .api(`/me/drive/root:${drivePath}:/content`)
              .options({ signal: nextSignal() })
              .header('Content-Type', 'application/octet-stream')
              .put(bytes),
          )
        : await uploadViaSession(client, drivePath, bytes, nextSignal);
    return formatUploadedItem(item);
  }

  const contentSize = Buffer.byteLength(args.content, 'utf-8');
  if (contentSize > SIMPLE_UPLOAD_MAX_BYTES) {
    return formatUploadedItem(
      await uploadViaSession(client, drivePath, Buffer.from(args.content, 'utf-8'), nextSignal),
    );
  }

  const endpoint = `/me/drive/root:${drivePath}:/content`;
  const response = await client
    .api(endpoint)
    .options({ signal: nextSignal() })
    .header('Content-Type', 'text/plain')
    .put(args.content);

  return formatUploadedItem(GraphUploadedItemSchema.parse(response));
}

function formatUploadedItem(item: z.infer<typeof GraphUploadedItemSchema>) {
  // `id` doubles as an item path for follow-up calls and `webUrl` is a
  // functional link, so both stay structural (same contract as formatItem).
  return {
    success: true,
    id: item.id,
    name: wrapUntrusted(item.name, 'microsoft-files:upload_file:name'),
    size: formatSize(item.size),
    webUrl: item.webUrl,
    message: 'File uploaded successfully',
  };
}

/**
 * Resumable upload for files larger than the simple-PUT limit. The upload
 * session URL returned by Graph is preauthenticated, so chunk PUTs go out
 * WITHOUT an Authorization header. Each request gets its own signal from
 * `nextSignal`, so the request timeout bounds one chunk, not the whole file.
 */
async function uploadViaSession(
  client: Client,
  drivePath: string,
  bytes: Buffer,
  nextSignal: () => AbortSignal,
): Promise<z.infer<typeof GraphUploadedItemSchema>> {
  const sessionResponse = await client
    .api(`/me/drive/root:${drivePath}:/createUploadSession`)
    .options({ signal: nextSignal() })
    .post({
      item: { '@microsoft.graph.conflictBehavior': 'replace' },
    });
  const { uploadUrl } = GraphUploadSessionSchema.parse(sessionResponse);
  // The upload URL comes from the upstream response and chunk PUTs carry user
  // file bytes without the bearer token, so the destination is validated
  // against the vendor-host policy before any byte leaves the connector.
  const safeUploadUrl = validateUploadSessionUrl(uploadUrl);

  let item: z.infer<typeof GraphUploadedItemSchema> | null = null;
  for (let start = 0; start < bytes.length; start += UPLOAD_CHUNK_BYTES) {
    const end = Math.min(start + UPLOAD_CHUNK_BYTES, bytes.length);
    // Copy into a fresh Uint8Array: Buffer views are typed over
    // ArrayBufferLike, which the DOM BodyInit union rejects.
    const chunk = new Uint8Array(end - start);
    chunk.set(bytes.subarray(start, end));
    const response = await fetch(safeUploadUrl, {
      method: 'PUT',
      // Reject redirects outright: a redirect hop could otherwise retarget
      // the preauthenticated chunk PUT to a non-vendor host.
      redirect: 'error',
      headers: {
        'Content-Length': String(end - start),
        'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}`,
      },
      body: chunk,
      signal: nextSignal(),
    });
    if (!response.ok) {
      const err = new Error(`Upload chunk failed: HTTP ${response.status}`) as Error & {
        statusCode?: number;
      };
      err.statusCode = response.status;
      throw err;
    }
    if (response.status === 200 || response.status === 201) {
      item = GraphUploadedItemSchema.parse(await response.json());
    }
  }
  if (!item) {
    throw new FilesBusinessError(
      'Upload session ended without returning the uploaded file.',
      'upload_file',
    );
  }
  return item;
}

export async function createFolder(
  client: Client,
  args: CreateFolderArgs,
  signal: AbortSignal,
): Promise<unknown> {
  // Checked whole first so a dot segment anywhere refuses the call.
  graphDrivePath(args.path, 'path', 'list_files');
  const pathParts = args.path.split('/').filter(Boolean);
  const folderName = pathParts.pop();

  if (!folderName) {
    throw new FilesBusinessError('Invalid folder path', 'create_folder');
  }

  const endpoint = buildDriveItemEndpoint('/' + pathParts.join('/'), '/children');

  const response = await client.api(endpoint).options({ signal }).post({
    name: folderName,
    folder: {},
    '@microsoft.graph.conflictBehavior': 'fail',
  });

  return {
    success: true,
    id: response.id,
    name: wrapUntrusted(response.name, 'microsoft-files:create_folder:name'),
    webUrl: response.webUrl,
    message: 'Folder created successfully',
  };
}

export async function deleteFile(
  client: Client,
  args: DeleteFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path);
  await client.api(endpoint).options({ signal }).delete();

  return {
    success: true,
    message: 'Item deleted successfully',
  };
}

export async function moveFile(
  client: Client,
  args: MoveFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const destEndpoint = buildDriveItemEndpoint(args.destinationPath, '', 'destinationPath');
  const sourceEndpoint = buildDriveItemEndpoint(args.sourcePath, '', 'sourcePath');
  const destFolder = await client.api(destEndpoint).options({ signal }).select('id').get();

  const update: Record<string, unknown> = {
    parentReference: { id: destFolder.id },
  };

  if (args.newName) {
    update.name = args.newName;
  }

  const response = await client.api(sourceEndpoint).options({ signal }).patch(update);

  return {
    success: true,
    id: response.id,
    name: wrapUntrusted(response.name, 'microsoft-files:move_file:name'),
    webUrl: response.webUrl,
    message: 'Item moved successfully',
  };
}

export async function copyFile(
  client: Client,
  args: CopyFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const sourceEndpoint = buildDriveItemEndpoint(args.sourcePath, '', 'sourcePath');
  const copyEndpoint = buildDriveItemEndpoint(args.sourcePath, '/copy', 'sourcePath');
  const destEndpoint = buildDriveItemEndpoint(args.destinationPath, '', 'destinationPath');
  const sourceItem = await client
    .api(sourceEndpoint)
    .options({ signal })
    .select('id,name')
    .get();

  const destFolder = await client.api(destEndpoint).options({ signal }).select('id').get();

  await client.api(copyEndpoint).options({ signal }).post({
    parentReference: { id: destFolder.id },
    name: args.newName ?? sourceItem.name,
  });

  return {
    success: true,
    message: 'Copy operation started. File will appear in destination shortly.',
  };
}

export async function getRecent(
  client: Client,
  args: GetRecentArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.top, 'top', 'get_recent');
  const top = Math.min(args.top ?? 25, 100);

  const response = await client
    .api('/me/drive/recent')
    .options({ signal })
    .top(top)
    .select('id,name,size,lastModifiedDateTime,webUrl,folder,file,parentReference')
    .get();

  const items: DriveItem[] = response.value ?? [];

  return {
    count: items.length,
    items: items.map((item) => formatItem(item, 'get_recent')),
  };
}

export async function getShared(
  client: Client,
  args: GetSharedArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.top, 'top', 'get_shared');
  const top = Math.min(args.top ?? 25, 100);

  const response = await client
    .api('/me/drive/sharedWithMe')
    .options({ signal })
    .top(top)
    .select('id,name,size,lastModifiedDateTime,webUrl,folder,file,parentReference')
    .get();

  const items: DriveItem[] = response.value ?? [];

  return {
    count: items.length,
    items: items.map((item) => formatItem(item, 'get_shared')),
  };
}

export async function shareFile(
  client: Client,
  args: ShareFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path, '/createLink');

  const response = await client.api(endpoint).options({ signal }).post({
    type: args.type ?? 'view',
    scope: args.scope ?? 'organization',
  });

  return {
    success: true,
    shareUrl: response.link?.webUrl,
    shareId: response.shareId,
    type: args.type ?? 'view',
    scope: args.scope ?? 'organization',
  };
}

export async function readTextFile(
  client: Client,
  args: ReadTextFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.maxSize, 'maxSize', 'read_text_file');
  const maxSize = args.maxSize ?? 100 * 1024;

  const endpoint = buildDriveItemEndpoint(args.path);
  const metadata = await client
    .api(endpoint)
    .options({ signal })
    .select('id,name,size,file,folder')
    .get();

  if (metadata.folder) {
    throw new FilesBusinessError('Cannot read folder contents as text', 'list_files');
  }

  // Graph can omit `size` on some items; an unknown size must fail CLOSED —
  // the metadata check is advisory only and the bounded download below is the
  // real ceiling, but silently accepting an unbounded fetch is not an option.
  if (typeof metadata.size !== 'number' || metadata.size > maxSize) {
    throw new FilesBusinessError(
      typeof metadata.size === 'number'
        ? `File too large (${formatSize(metadata.size)}). Max size: ${formatSize(maxSize)}`
        : `File size is unknown. Max size: ${formatSize(maxSize)}`,
      'read_text_file',
    );
  }

  const mimeType: string = metadata.file?.mimeType ?? '';
  const isText =
    mimeType.startsWith('text/') ||
    mimeType.includes('json') ||
    mimeType.includes('xml') ||
    mimeType.includes('javascript') ||
    metadata.name.match(/\.(txt|md|json|xml|csv|log|yml|yaml|html|css|js|ts|py|rb|sh|java|c|cpp|h|go|rs)$/i);

  if (!isText) {
    throw new FilesBusinessError(
      `File appears to be binary (${wrapUntrusted(mimeType || 'unknown', 'microsoft-files:read_text_file:mimeType')}). Cannot read as text.`,
      'download_file',
    );
  }

  // Download through the same byte-capped helper read_document uses: the
  // metadata pre-check above can be stale, so the body itself is bounded.
  const bytes = await fetchDriveItemBytes(
    buildDriveItemEndpoint(args.path, '/content'),
    signal,
    maxSize,
    'download_file',
  );

  return {
    name: wrapUntrusted(metadata.name, 'microsoft-files:read_text_file:name'),
    size: formatSize(metadata.size),
    mimeType,
    content: wrapUntrusted(bytes.toString('utf8'), 'microsoft-files:read_text_file:content'),
  };
}

// ---------------------------------------------------------------------------
// Permission management (invite / list / revoke)
// ---------------------------------------------------------------------------

// Graph collection endpoints page their results via @odata.nextLink. Follow
// the chain so results are not silently truncated, but bound the page count
// so a huge or hostile collection cannot pin the connector in a fetch loop;
// the caller surfaces `truncated: true` when the bound is hit.
const MAX_LIST_PAGES = 10;

// nextLink is an absolute URL supplied by the upstream and the SDK attaches
// the bearer token to whatever it fetches, so a link is only followed when it
// continues the list that was asked for: Graph v1.0, the same path segment by
// segment (each decoded once and compared exactly, since drive and item IDs
// are case-sensitive), and no query keys beyond paging ones. Any other link
// ends the list (results so far are still returned, flagged truncated).
const CONTINUATION_QUERY_KEYS = new Set(['$skiptoken', '$skip', '$top']);

function continuationUrl(startEndpoint: string, nextLink: string): string | undefined {
  let url: URL;
  let actual: string[];
  let expected: string[];
  try {
    url = new URL(nextLink);
    actual = url.pathname.split('/').map(decodeURIComponent);
    expected = ['', 'v1.0', ...startEndpoint.split('/').slice(1)].map(decodeURIComponent);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'graph.microsoft.com' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    // An empty fragment leaves url.hash empty, so check the raw link.
    nextLink.includes('#')
  ) {
    return undefined;
  }
  if (actual.length !== expected.length || actual.some((segment, i) => segment !== expected[i])) {
    return undefined;
  }
  if (![...url.searchParams.keys()].every((key) => CONTINUATION_QUERY_KEYS.has(key.toLowerCase()))) {
    return undefined;
  }
  // Send the URL as parsed here, not the raw link: the Graph SDK only treats
  // a lowercase `https://` string as absolute, so a spelling such as
  // `HTTPS://` or a backslash would otherwise reach a different path.
  return url.href;
}

const REFUSED_NEXT_LINK_NOTE =
  "Stopped early: Microsoft's link to the next page did not belong to this list, so it was not followed. Results so far are shown.";

interface PagedValues<S extends { value: unknown[] }> {
  value: S['value'];
  truncated: boolean;
  refusedNextLink: boolean;
}

async function collectPagedValues<S extends { value: unknown[]; '@odata.nextLink'?: string }>(
  client: Client,
  endpoint: string,
  schema: z.ZodType<S>,
  signal: AbortSignal,
): Promise<PagedValues<S>> {
  const all: unknown[] = [];
  let next: string | undefined = endpoint;
  let pages = 0;
  let truncated = false;
  let refusedNextLink = false;
  while (next) {
    if (pages >= MAX_LIST_PAGES) {
      truncated = true;
      break;
    }
    const parsed: S = schema.parse(await client.api(next).options({ signal }).get());
    all.push(...parsed.value);
    pages += 1;
    const nextLink: string | undefined = parsed['@odata.nextLink'];
    next = nextLink === undefined ? undefined : continuationUrl(endpoint, nextLink);
    if (nextLink !== undefined && next === undefined) {
      truncated = true;
      refusedNextLink = true;
    }
  }
  return { value: all as S['value'], truncated, refusedNextLink };
}

export async function inviteToFile(
  client: Client,
  args: InviteToFileArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path, '/invite');
  const response = await client
    .api(endpoint)
    .options({ signal })
    .post({
      recipients: args.recipients.map((email) => ({ email })),
      requireSignIn: true,
      sendInvitation: args.sendInvitation ?? false,
      roles: [args.role ?? 'read'],
      ...(args.message ? { message: args.message } : {}),
    });

  const parsed = GraphPermissionListSchema.parse(response);

  return {
    success: true,
    permissions: parsed.value.map((permission) =>
      formatPermission(permission, 'invite_to_file'),
    ),
    message: 'Sharing invitation created',
  };
}

export async function listFilePermissions(
  client: Client,
  args: ListFilePermissionsArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path, '/permissions');
  const { value, truncated, refusedNextLink } = await collectPagedValues(
    client,
    endpoint,
    GraphPermissionListSchema,
    signal,
  );

  return {
    count: value.length,
    truncated,
    ...(refusedNextLink ? { note: REFUSED_NEXT_LINK_NOTE } : {}),
    permissions: value.map((permission) =>
      formatPermission(permission, 'list_file_permissions'),
    ),
  };
}

export async function revokeFilePermission(
  client: Client,
  args: RevokeFilePermissionArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(
    args.path,
    `/permissions/${graphIdSegment(args.permissionId, 'permissionId', 'list_file_permissions')}`,
  );
  await client.api(endpoint).options({ signal }).delete();

  return {
    success: true,
    permissionId: args.permissionId,
    message: 'Permission revoked successfully',
  };
}

// ---------------------------------------------------------------------------
// Version history (list / restore)
// ---------------------------------------------------------------------------

export async function listFileVersions(
  client: Client,
  args: ListFileVersionsArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(args.path, '/versions');
  const { value, truncated, refusedNextLink } = await collectPagedValues(
    client,
    endpoint,
    GraphDriveItemVersionListSchema,
    signal,
  );

  return {
    count: value.length,
    truncated,
    ...(refusedNextLink ? { note: REFUSED_NEXT_LINK_NOTE } : {}),
    versions: value.map((version) => ({
      // Structural, NOT enveloped: version.id round-trips verbatim as the
      // versionId argument of restore_file_version.
      id: version.id,
      modifiedAt: wrapUntrusted(
        version.lastModifiedDateTime,
        'microsoft-files:list_file_versions:modifiedAt',
      ),
      size: formatSize(version.size),
      lastModifiedBy: wrapUntrusted(
        version.lastModifiedBy?.user?.displayName,
        'microsoft-files:list_file_versions:lastModifiedBy',
      ),
    })),
  };
}

export async function restoreFileVersion(
  client: Client,
  args: RestoreFileVersionArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = buildDriveItemEndpoint(
    args.path,
    `/versions/${graphIdSegment(args.versionId, 'versionId', 'list_file_versions')}/restoreVersion`,
  );
  await client.api(endpoint).options({ signal }).post({});

  return {
    success: true,
    versionId: args.versionId,
    message: 'Version restored successfully. The restored content becomes the current version.',
  };
}

// ---------------------------------------------------------------------------
// Activity feed
// ---------------------------------------------------------------------------

export async function listFileActivities(
  client: Client,
  args: ListFileActivitiesArgs,
  signal: AbortSignal,
): Promise<unknown> {
  const endpoint = args.path
    ? buildDriveItemEndpoint(args.path, '/activities')
    : '/me/drive/activities';
  const { value, truncated, refusedNextLink } = await collectPagedValues(
    client,
    endpoint,
    GraphItemActivityListSchema,
    signal,
  );

  return {
    count: value.length,
    truncated,
    ...(refusedNextLink ? { note: REFUSED_NEXT_LINK_NOTE } : {}),
    activities: value.map((activity) =>
      formatActivity(activity, 'list_file_activities'),
    ),
  };
}

// ---------------------------------------------------------------------------
// Document text extraction (docx / pptx)
// ---------------------------------------------------------------------------

// Matches the shared Graph client's defaultVersion (v1.0); raw fetch is only
// used for binary content the SDK cannot hand back as bytes.
const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';

const DEFAULT_READ_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_READ_DOCUMENT_MAX_CHARS = 100_000;

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/**
 * Download a drive item's bytes with a hard size ceiling. The caller's
 * metadata pre-check is advisory only (Graph metadata can be stale or
 * inconsistent), so the body itself is independently bounded: a declared
 * content-length over the cap fails fast, and the stream is cancelled the
 * moment it overruns.
 *
 * Graph answers /content with a 302 to a short-lived pre-authenticated
 * download URL, so redirects are followed MANUALLY: every hop is revalidated
 * against the vendor-host policy (a hostile upstream response must not be
 * able to retarget the download at an arbitrary address), the hop count is
 * capped, and the bearer token is only ever sent to the Graph host — never
 * forwarded across origins.
 */
const MAX_CONTENT_REDIRECT_HOPS = 3;

async function fetchDriveItemBytes(
  endpoint: string,
  signal: AbortSignal,
  maxBytes: number,
  nextStep = 'read_document',
): Promise<Buffer> {
  let url = `${GRAPH_BASE_URL}${endpoint}`;
  let token: string | undefined = await getAccessToken();
  let response: Response;
  for (let hops = 0; ; hops += 1) {
    const page = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      redirect: 'manual',
      signal,
    });
    if (page.status >= 300 && page.status < 400) {
      // Best-effort cleanup of the (typically empty) redirect body, not awaited
      // so a cancel that never settles cannot hold the redirect; the policy
      // decisions below are the observable part.
      void page.body?.cancel().catch(() => undefined);
      const location = page.headers.get('location');
      if (!location) {
        throw new FilesBusinessError(
          `Document download returned HTTP ${page.status} without a Location header.`,
          nextStep,
        );
      }
      if (hops >= MAX_CONTENT_REDIRECT_HOPS) {
        throw new FilesBusinessError(
          'Document download exceeded the redirect limit.',
          nextStep,
        );
      }
      // Resolve relative Locations, then revalidate against the vendor-host
      // policy — a refusal here is an observable error, never a silent follow.
      const target = validateContentRedirectUrl(new URL(location, url).toString());
      // Drop the bearer token before any hop off the Graph origin.
      if (target.hostname !== new URL(url).hostname) {
        token = undefined;
      }
      url = target.toString();
      continue;
    }
    response = page;
    break;
  }
  if (!response.ok) {
    // statusCode lets withGraphRetry invalidate the cached token and retry on 401.
    const err = new Error(`Graph content request failed: HTTP ${response.status}`) as Error & {
      statusCode?: number;
    };
    err.statusCode = response.status;
    throw err;
  }
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > maxBytes) {
    throw new FilesBusinessError(
      `File download exceeds the maximum size of ${formatSize(maxBytes)}.`,
      nextStep,
    );
  }
  if (!response.body) {
    return Buffer.from(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new FilesBusinessError(
        `File download exceeds the maximum size of ${formatSize(maxBytes)}.`,
        nextStep,
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function readDocument(
  client: Client,
  args: ReadDocumentArgs,
  signal: AbortSignal,
): Promise<unknown> {
  assertPositiveIntegerLimit(args.maxSize, 'maxSize', 'read_document');
  assertPositiveIntegerLimit(args.maxChars, 'maxChars', 'read_document');
  const maxSize = args.maxSize ?? DEFAULT_READ_DOCUMENT_MAX_BYTES;
  const maxChars = args.maxChars ?? DEFAULT_READ_DOCUMENT_MAX_CHARS;

  const endpoint = buildDriveItemEndpoint(args.path);
  const metadata = GraphDriveItemContentMetadataSchema.parse(
    await client.api(endpoint).options({ signal }).select('id,name,size,file,folder').get(),
  );

  if (metadata.folder) {
    throw new FilesBusinessError('Cannot read a folder as a document', 'list_files');
  }

  if ((metadata.size ?? 0) > maxSize) {
    throw new FilesBusinessError(
      `File too large (${formatSize(metadata.size)}). Max size: ${formatSize(maxSize)}`,
      'read_document',
    );
  }

  const name = metadata.name ?? '';
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  const mimeType = metadata.file?.mimeType ?? '';
  const isDocx = extension === 'docx' || mimeType === DOCX_MIME;
  const isPptx = extension === 'pptx' || mimeType === PPTX_MIME;

  if (extension === 'pdf' || mimeType === 'application/pdf') {
    throw new FilesBusinessError(
      'PDF text extraction is not supported. Use download_file to get the file instead.',
      'download_file',
    );
  }
  if (!isDocx && !isPptx) {
    // mimeType/extension come from the vendor response; envelope the fragment
    // before interpolating it into a model-visible error message.
    const displayType = wrapUntrusted(
      mimeType || extension || 'unknown',
      'microsoft-files:read_document:mimeType',
    );
    throw new FilesBusinessError(
      `Unsupported document type (${displayType}). read_document supports .docx and .pptx; use read_text_file for plain-text files or download_file otherwise.`,
      'read_text_file',
    );
  }

  const bytes = await fetchDriveItemBytes(
    buildDriveItemEndpoint(args.path, '/content'),
    signal,
    maxSize,
  );

  let text: string;
  try {
    text = isDocx ? extractDocxText(bytes) : extractPptxText(bytes);
  } catch (err) {
    if (err instanceof InvalidOfficeDocumentError) {
      throw new FilesBusinessError(
        `Could not extract text (${err.message}). The file may be corrupt or not a real Office Open XML document.`,
        'download_file',
      );
    }
    throw err;
  }

  const truncated = text.length > maxChars;
  return {
    name: wrapUntrusted(metadata.name, 'microsoft-files:read_document:name'),
    size: formatSize(metadata.size),
    mimeType,
    truncated,
    content: wrapUntrusted(
      truncated ? text.slice(0, maxChars) : text,
      'microsoft-files:read_document:content',
    ),
  };
}
