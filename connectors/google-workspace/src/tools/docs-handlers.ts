import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { getAccountManager, resolveEmail } from '../modules/accounts/index.js';
import { getDocsService } from '../modules/docs/index.js';
import { getDriveService } from '../modules/drive/index.js';
import { idFromUri } from '../modules/docs/tabCopy.js';
import { extractDocumentIdFromUrl } from '../modules/docs/formatters.js';
import {
  ReadDocumentOptions,
  CreateDocumentOptions,
  AppendDocumentOptions,
  ReplaceDocumentOptions,
  FindReplaceOptions,
  ListTabsOptions,
  BatchUpdateDocumentOptions,
  DocumentResponse,
  DocsBatchUpdateResponse,
  TabListResponse,
  TabWriteResponse,
  TabDeleteResponse,
  InsertTextPosition,
  InsertTextResponse,
  TabCopyResponse,
} from '../modules/docs/types.js';
import { McpToolResponse } from './types.js';
import {
  readAliasedBoolean,
  readAliasedNumber,
  readAliasedString,
  readAliasedValue
} from './arg-aliases.js';
import { wrapUntrustedContent, wrapUntrustedJsonControls } from '../utils/untrusted-controls.js';
import { preserveGoogleRetryDecision } from '../utils/google-retry.js';
import { operationFailure } from '../utils/apiError.js';

// Handler argument types
interface ReadDocumentArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  max_chars?: number;
  maxChars?: number;
  return_json?: boolean;
  returnJson?: boolean;
  tab_id?: string;
  tabId?: string;
  all_tabs?: boolean;
  allTabs?: boolean;
}

interface CreateDocumentArgs {
  email?: string;
  title: string;
  content?: string;
}

interface AppendDocumentArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  text: string;
  tab_id?: string;
  tabId?: string;
}

interface ReplaceDocumentArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  content: string;
  tab_id?: string;
  tabId?: string;
}

interface FindReplaceArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  find_text?: string;
  findText?: string;
  replace_text?: string;
  replaceText?: string;
  match_case?: boolean;
  matchCase?: boolean;
  tab_id?: string;
  tabId?: string;
}

interface ExtractIdArgs {
  input: string;
}

interface ListTabsArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  include_word_count?: boolean;
  includeWordCount?: boolean;
  return_json?: boolean;
  returnJson?: boolean;
}

interface BatchUpdateDocumentArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  requests: object[];
  write_control?: {
    requiredRevisionId?: string;
  };
  writeControl?: {
    requiredRevisionId?: string;
  };
  return_json?: boolean;
  returnJson?: boolean;
}

interface AddDocumentTabArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  title: string;
  parent_tab_id?: string;
  parentTabId?: string;
  position?: number;
}

interface UpdateDocumentTabArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  tab_id?: string;
  tabId?: string;
  title?: string;
  parent_tab_id?: string;
  parentTabId?: string;
  position?: number;
}

interface DeleteDocumentTabArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  tab_id?: string;
  tabId?: string;
  delete_sub_tabs?: boolean;
  deleteSubTabs?: boolean;
}

interface InsertDocumentTextArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  tab_id?: string;
  tabId?: string;
  anchor_text?: string;
  anchorText?: string;
  position?: string;
  text: string;
  match_case?: boolean;
  matchCase?: boolean;
  expect_empty_paragraph?: boolean;
  expectEmptyParagraph?: boolean;
}

interface CopyDocumentTabArgs {
  email?: string;
  document_id?: string;
  documentId?: string;
  source_tab_id?: string;
  sourceTabId?: string;
  target_tab_id?: string;
  targetTabId?: string;
  new_tab_title?: string;
  newTabTitle?: string;
  new_tab_parent_id?: string;
  newTabParentId?: string;
  new_tab_position?: number;
  newTabPosition?: number;
}

/**
 * Format DocumentResponse as human-readable text
 */
export function formatDocumentResponseAsText(doc: DocumentResponse): string {
  const lines: string[] = [];
  lines.push(`Document: ${doc.title}`);
  lines.push(`URL: ${doc.documentUrl}`);
  lines.push(`ID: ${doc.documentId}`);

  if (doc.requestedTab) {
    const subTabs = doc.requestedTab.childCount ?? 0;
    const subTabNote = subTabs > 0
      ? ` (${subTabs} sub-tab${subTabs !== 1 ? 's' : ''}, not included — read them by tab_id)`
      : '';
    lines.push(`Tab: ${doc.requestedTab.path} [tabId: ${doc.requestedTab.tabId}]${subTabNote}`);
  } else if (doc.shownTab && doc.tabCount !== undefined && doc.tabCount > 1) {
    lines.push(
      `Tabs: ${doc.tabCount} — showing the first tab "${doc.shownTab.title}" [tabId: ${doc.shownTab.tabId}]. ` +
        'Pass tab_id (or all_tabs: true) to read others; list_workspace_document_tabs shows the tree.'
    );
  }

  if (doc.truncated) {
    lines.push('Status: TRUNCATED (content exceeded limit)');
  }
  
  if (doc.content !== undefined) {
    lines.push('---');
    lines.push(doc.content);
  }
  
  return wrapUntrustedContent(lines.join('\n'), `google-workspace:docs:document/${doc.documentId}`);
}

/**
 * Format a document's tab tree as human-readable text: one line per tab,
 * indented by nesting level and numbered by path (1., 1.1., 1.1.1.).
 */
export function formatTabsAsText(result: TabListResponse): string {
  const tabs = result.tabs;
  if (!tabs || tabs.length === 0) {
    return 'No tabs found.';
  }

  const topLevel = tabs.filter((tab) => tab.nestingLevel === 0).length;
  const lines: string[] = [];
  lines.push(`Tabs: ${tabs.length} (${topLevel} top-level)\n`);

  const numbers = new Map<string, string>();
  for (const tab of tabs) {
    const parentNumber = tab.parentTabId !== null ? numbers.get(tab.parentTabId) ?? '' : '';
    const number = `${parentNumber}${tab.index + 1}.`;
    numbers.set(tab.tabId, number);

    let line = `${'   '.repeat(tab.nestingLevel)}${number} ${tab.title} [tabId: ${tab.tabId}]`;
    if (tab.childCount > 0) {
      line += ` (${tab.childCount} sub-tab${tab.childCount !== 1 ? 's' : ''})`;
    }
    if (tab.wordCount !== undefined) {
      line += ` (${tab.wordCount} words)`;
    }
    lines.push(line);
  }

  return wrapUntrustedContent(lines.join('\n'), `google-workspace:docs:tabs/${result.documentId}`);
}

/**
 * `Document: <title>` line for edit results, with the Google-authored title enveloped.
 */
function formatEnvelopedDocumentLine(doc: DocumentResponse, documentId: string): string {
  return `Document: ${wrapUntrustedContent(doc.title ?? '', `google-workspace:docs:document/${documentId}`)}`;
}

/** A tab id, enveloped: a document's author can choose it. */
function envelopedTabId(doc: DocumentResponse, tabId: string): string {
  return wrapUntrustedContent(tabId, `google-workspace:docs:document/${doc.documentId}`);
}

/**
 * ` (tab <id>)` suffix for the first line of a tab-scoped edit result (id only).
 */
function tabSuffix(doc: DocumentResponse): string {
  return doc.requestedTab ? ` (tab ${envelopedTabId(doc, doc.requestedTab.tabId)})` : '';
}

/**
 * Read a Google Docs document
 */
export async function handleReadDocument(args: ReadDocumentArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const maxChars = readAliasedNumber(rawArgs, 'max_chars', 'maxChars');
  const returnJson = readAliasedBoolean(rawArgs, 'return_json', 'returnJson');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  const allTabs = readAliasedBoolean(rawArgs, 'all_tabs', 'allTabs');

  if (tabId !== undefined && allTabs === true) {
    throw new McpError(ErrorCode.InvalidParams, 'Pass either tab_id or all_tabs, not both.');
  }
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: ReadDocumentOptions = {
      maxChars,
      returnJson,
      ...(tabId !== undefined ? { tabId } : {}),
      ...(allTabs === true ? { allTabs } : {}),
    };
    
    const result = await docsService.getDocument(email, documentId as string, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to read document');
    }
    
    if (returnJson) {
      return wrapUntrustedJsonControls(result.data, `google-workspace:docs:document/${documentId}`, ['documentId', 'revisionId']);
    }
    
    // Format as human-readable text
    const docResponse = result.data as DocumentResponse;
    return formatDocumentResponseAsText(docResponse);
  });
}

/**
 * Create a new Google Docs document
 */
export async function handleCreateDocument(args: CreateDocumentArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: CreateDocumentOptions = {
      title: args.title,
      content: args.content,
    };
    
    const result = await docsService.createDocument(email, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to create document');
    }
    
    const docResponse = result.data as DocumentResponse;
    return `Document created successfully!\n\nTitle: ${docResponse.title}\nURL: ${docResponse.documentUrl}\nID: ${docResponse.documentId}`;
  });
}

/**
 * Append text to a Google Docs document
 */
export async function handleAppendDocument(args: AppendDocumentArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: AppendDocumentOptions = {
      documentId: documentId as string,
      text: args.text,
      ...(tabId !== undefined ? { tabId } : {}),
    };
    
    const result = await docsService.appendToDocument(email, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to append to document');
    }
    
    const docResponse = result.data as DocumentResponse;
    return `Text appended successfully!${tabSuffix(docResponse)}\n\n${formatEnvelopedDocumentLine(docResponse, documentId as string)}\nURL: ${docResponse.documentUrl}`;
  });
}

/**
 * Replace entire content of a Google Docs document
 */
export async function handleReplaceDocument(args: ReplaceDocumentArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: ReplaceDocumentOptions = {
      documentId: documentId as string,
      content: args.content,
      ...(tabId !== undefined ? { tabId } : {}),
    };
    
    const result = await docsService.replaceDocument(email, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to replace document content');
    }
    
    const docResponse = result.data as DocumentResponse;
    return `Document content replaced successfully!${tabSuffix(docResponse)}\n\n${formatEnvelopedDocumentLine(docResponse, documentId as string)}\nURL: ${docResponse.documentUrl}`;
  });
}

/**
 * Find and replace text in a Google Docs document
 */
export async function handleFindAndReplace(args: FindReplaceArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const findText = readAliasedString(rawArgs, 'find_text', 'findText');
  const replaceText = readAliasedString(rawArgs, 'replace_text', 'replaceText');
  const matchCase = readAliasedBoolean(rawArgs, 'match_case', 'matchCase');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: FindReplaceOptions = {
      documentId: documentId as string,
      findText: findText as string,
      replaceText: replaceText as string,
      matchCase,
      ...(tabId !== undefined ? { tabId } : {}),
    };
    
    const result = await docsService.findAndReplace(email, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to find and replace');
    }
    
    const occurrences = result.occurrencesChanged ?? 0;
    const docResponse = result.data as DocumentResponse;
    const documentLine = formatEnvelopedDocumentLine(docResponse, documentId as string);
    // Without tab_id the replace covers every tab; say so on multi-tab documents.
    const scopeNote = tabId === undefined && (docResponse.tabCount ?? 0) > 1
      ? `\nSearched all ${docResponse.tabCount} tabs. Pass tab_id to limit a replace to one tab.`
      : '';
    
    if (occurrences === 0) {
      // A tab-scoped miss names the tab searched, not the whole document.
      const searched = docResponse.requestedTab
        ? `tab ${envelopedTabId(docResponse, docResponse.requestedTab.tabId)}` : 'the document';
      return `No occurrences of "${findText}" found in ${searched}.\n\n${documentLine}\nURL: ${docResponse.documentUrl}${scopeNote}`;
    }
    
    return `Find and replace completed!${tabSuffix(docResponse)}\n\nReplaced ${occurrences} occurrence${occurrences !== 1 ? 's' : ''} of "${findText}" with "${replaceText}"\n\n${documentLine}\nURL: ${docResponse.documentUrl}${scopeNote}`;
  });
}

/**
 * Extract document ID from URL or validate existing ID
 */
export async function handleExtractDocumentId(args: ExtractIdArgs): Promise<McpToolResponse | string | object> {
  const documentId = extractDocumentIdFromUrl(args.input);
  
  if (!documentId) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Could not extract document ID from input: "${args.input}". Expected a Google Docs URL (e.g., https://docs.google.com/document/d/{id}/edit) or a valid document ID.`
    );
  }
  
  return `Document ID: ${documentId}`;
}

/**
 * List tabs in a Google Docs document
 */
export async function handleListDocumentTabs(args: ListTabsArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const includeWordCount = readAliasedBoolean(rawArgs, 'include_word_count', 'includeWordCount');
  const returnJson = readAliasedBoolean(rawArgs, 'return_json', 'returnJson');
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: ListTabsOptions = {
      documentId: documentId as string,
      includeWordCount,
    };
    
    const result = await docsService.listTabs(email, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to list document tabs');
    }
    
    const tabList = result.data as TabListResponse;
    if (returnJson) {
      return wrapUntrustedJsonControls(
        {
          documentId: tabList.documentId,
          title: tabList.title,
          tabCount: tabList.tabs.length,
          tabs: tabList.tabs,
        },
        `google-workspace:docs:tabs/${tabList.documentId}`,
        ['documentId']
      );
    }
    return formatTabsAsText(tabList);
  });
}

/**
 * Batch update a Google Docs document with multiple operations
 */
export async function handleBatchUpdateDocument(args: BatchUpdateDocumentArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentIdInput = readAliasedString(rawArgs, 'document_id', 'documentId');
  const writeControl = readAliasedValue<{ requiredRevisionId?: string }>(rawArgs, 'write_control', 'writeControl');
  const returnJson = readAliasedBoolean(rawArgs, 'return_json', 'returnJson');
  
  // Resolve email - uses instance account if not provided, validates if provided
  const email = await resolveEmail(args);
  
  // Extract document ID from URL or use raw ID
  const documentId = extractDocumentIdFromUrl(documentIdInput as string);
  if (!documentId) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid document ID or URL: "${documentIdInput}". Provide a valid Google Docs URL or document ID.`
    );
  }
  
  return await accountManager.withTokenRenewal(email, async () => {
    const docsService = getDocsService();
    
    const options: BatchUpdateDocumentOptions = {
      requests: args.requests as BatchUpdateDocumentOptions['requests'],
      writeControl,
      returnJson,
    };
    
    const result = await docsService.batchUpdate(email, documentId, options);
    
    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to update document');
    }
    
    if (returnJson) {
      return wrapUntrustedJsonControls(result.data, `google-workspace:docs:batch-update/${documentId}`, ['documentId']);
    }
    
    // Format as human-readable text
    const response = result.data as DocsBatchUpdateResponse;
    const repliesCount = response.replies?.length ?? 0;
    const lines: string[] = [
      'Document updated successfully!',
      '',
      `Document ID: ${documentId}`,
      `URL: https://docs.google.com/document/d/${documentId}/edit`,
      `Changes applied: ${repliesCount} request(s)`,
    ];
    
    // Include revision ID if present in the response's write control
    if (response.writeControl?.requiredRevisionId) {
      lines.push(`Revision ID: ${response.writeControl.requiredRevisionId}`);
    }
    
    return lines.join('\n');
  });
}

/**
 * `under "<parent path>"` / `at the top level` for a tab's placement.
 */
function placementPhrase(parent: TabWriteResponse['parent']): string {
  return parent ? `under "${parent.path}"` : 'at the top level';
}

/**
 * A WARNING line naming any difference between where the caller asked the tab
 * to go and where the document reports it after the write (no silent mismatch).
 */
function placementMismatch(data: TabWriteResponse): string | undefined {
  const notes: string[] = [];
  const actualParent = data.parent?.tabId ?? null;
  if (actualParent !== data.requestedParentTabId) {
    const wanted = data.requestedParentTabId !== null
      ? `under tab ${data.requestedParentTabId}`
      : 'at the top level';
    notes.push(`it was meant to go ${wanted}, but the document shows it ${placementPhrase(data.parent)}`);
  }
  if (data.tab.index !== data.requestedPosition) {
    notes.push(`the requested position was ${data.requestedPosition}, but the document reports position ${data.tab.index}`);
  }
  return notes.length > 0 ? `WARNING: ${notes.join('; ')}. Check the tab list before going on.` : undefined;
}

/**
 * Result of add_workspace_document_tab (titles enveloped).
 */
export function formatTabAddedAsText(data: TabWriteResponse): string {
  const where = data.parent
    ? `under "${data.parent.path}" at position ${data.tab.index}`
    : `at the top level, position ${data.tab.index}`;
  const lines = [`Tab added: "${data.tab.title}" [tabId: ${data.tab.tabId}] ${where} (0 = first).`];
  const mismatch = placementMismatch(data);
  if (mismatch) lines.push(mismatch);
  return wrapUntrustedContent(lines.join('\n'), `google-workspace:docs:tabs/${data.documentId}`);
}

/**
 * Result of update_workspace_document_tab (titles enveloped).
 */
export function formatTabUpdatedAsText(data: TabWriteResponse): string {
  if (!data.changed) {
    return wrapUntrustedContent(
      `No change: tab "${data.tab.path}" [tabId: ${data.tab.tabId}] already has that title, parent and position.`,
      `google-workspace:docs:tabs/${data.documentId}`
    );
  }
  const lines = [
    `Tab updated: "${data.tab.title}" [tabId: ${data.tab.tabId}] — now ${placementPhrase(data.parent)}, position ${data.tab.index} (0 = first).`,
  ];
  const mismatch = placementMismatch(data);
  if (mismatch) lines.push(mismatch);
  return wrapUntrustedContent(lines.join('\n'), `google-workspace:docs:tabs/${data.documentId}`);
}

/**
 * Result of delete_workspace_document_tab: the tab and every sub-tab deleted with it.
 */
export function formatTabDeletedAsText(data: TabDeleteResponse): string {
  const head = `Deleted tab "${data.deleted.path}" [tabId: ${data.deleted.tabId}]`;
  const count = data.descendants.length;
  const text = count === 0
    ? `${head}. It had no sub-tabs.`
    : [
        `${head} and ${count} sub-tab${count !== 1 ? 's' : ''}:`,
        ...data.descendants.map((tab) => `- "${tab.path}" [tabId: ${tab.tabId}]`),
      ].join('\n');
  return wrapUntrustedContent(text, `google-workspace:docs:tabs/${data.documentId}`);
}

const INSERT_POSITION_PHRASES: Record<InsertTextPosition, string> = {
  after: 'after the anchor',
  before: 'before the anchor',
  next_paragraph_start: 'at the start of the paragraph after the anchor',
};

/**
 * Result of insert_workspace_document_text (tab title enveloped).
 */
export function formatInsertTextAsText(data: InsertTextResponse): string {
  const target = data.targetParagraph;
  const text =
    `Inserted ${data.insertedChars} characters (${data.newParagraphs} new paragraph${data.newParagraphs !== 1 ? 's' : ''}) ` +
    `${INSERT_POSITION_PHRASES[data.position]} in tab "${data.tab.path}" [tabId: ${data.tab.tabId}]. ` +
    `The paragraph there was ${target.wasEmpty ? 'empty' : 'not empty'}, ${target.bulleted ? 'bulleted' : 'not bulleted'}, style ${target.namedStyleType}.` +
    (data.removedChars > 0
      ? ` ${data.removedChars} control or private-use character${data.removedChars !== 1 ? 's' : ''} that Google Docs can't store ${data.removedChars !== 1 ? 'were' : 'was'} left out.`
      : '');
  return wrapUntrustedContent(text, `google-workspace:docs:document/${data.documentId}`);
}

/**
 * `position` as a number, or undefined (the type guard has already checked it).
 */
function readPosition(rawArgs: Record<string, unknown>): number | undefined {
  return typeof rawArgs.position === 'number' ? rawArgs.position : undefined;
}

/**
 * Add a tab to a Google Docs document
 */
export async function handleAddDocumentTab(args: AddDocumentTabArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const parentTabId = readAliasedString(rawArgs, 'parent_tab_id', 'parentTabId');
  const position = readPosition(rawArgs);

  const email = await resolveEmail(args);

  return await accountManager.withTokenRenewal(email, async () => {
    const result = await getDocsService().addTab(email, {
      documentId: documentId as string,
      title: args.title,
      ...(parentTabId !== undefined ? { parentTabId } : {}),
      ...(position !== undefined ? { position } : {}),
    });

    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to add document tab');
    }
    return formatTabAddedAsText(result.data as TabWriteResponse);
  });
}

/**
 * Rename and/or move a tab in a Google Docs document
 */
export async function handleUpdateDocumentTab(args: UpdateDocumentTabArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  const parentTabId = readAliasedString(rawArgs, 'parent_tab_id', 'parentTabId');
  const position = readPosition(rawArgs);

  const email = await resolveEmail(args);

  return await accountManager.withTokenRenewal(email, async () => {
    const result = await getDocsService().updateTab(email, {
      documentId: documentId as string,
      tabId: tabId as string,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(parentTabId !== undefined ? { parentTabId } : {}),
      ...(position !== undefined ? { position } : {}),
    });

    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to update document tab');
    }
    return formatTabUpdatedAsText(result.data as TabWriteResponse);
  });
}

/**
 * Delete a tab (and all its sub-tabs) from a Google Docs document
 */
export async function handleDeleteDocumentTab(args: DeleteDocumentTabArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  const deleteSubTabs = readAliasedBoolean(rawArgs, 'delete_sub_tabs', 'deleteSubTabs');

  const email = await resolveEmail(args);

  return await accountManager.withTokenRenewal(email, async () => {
    const result = await getDocsService().deleteTab(email, {
      documentId: documentId as string,
      tabId: tabId as string,
      ...(deleteSubTabs === true ? { deleteSubTabs } : {}),
    });

    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to delete document tab');
    }
    return formatTabDeletedAsText(result.data as TabDeleteResponse);
  });
}

/**
 * Insert plain text into one tab next to a unique anchor
 */
export async function handleInsertDocumentText(args: InsertDocumentTextArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const tabId = readAliasedString(rawArgs, 'tab_id', 'tabId');
  const anchorText = readAliasedString(rawArgs, 'anchor_text', 'anchorText');
  const matchCase = readAliasedBoolean(rawArgs, 'match_case', 'matchCase');
  const expectEmptyParagraph = readAliasedBoolean(rawArgs, 'expect_empty_paragraph', 'expectEmptyParagraph');
  const position = (typeof rawArgs.position === 'string' ? rawArgs.position : 'after') as InsertTextPosition;

  const email = await resolveEmail(args);

  return await accountManager.withTokenRenewal(email, async () => {
    const result = await getDocsService().insertText(email, {
      documentId: documentId as string,
      ...(tabId !== undefined ? { tabId } : {}),
      anchorText: anchorText as string,
      position,
      text: args.text,
      matchCase: matchCase ?? true,
      // Unset → the service's default (on for next_paragraph_start); an explicit false is kept.
      ...(expectEmptyParagraph !== undefined ? { expectEmptyParagraph } : {}),
    });

    if (!result.success || !result.data) {
      throw operationFailure(result, result.error || 'Failed to insert text');
    }
    return formatInsertTextAsText(result.data as InsertTextResponse);
  });
}

/** Plain-language names for element kinds a copy can't reproduce. */
const NOT_COPIED_LABELS: Record<string, string> = {
  inlineObjectElement: 'images',
  positionedObject: 'floating images',
  footnoteReference: 'footnotes',
  equation: 'equations',
  horizontalRule: 'horizontal lines',
  columnBreak: 'column breaks',
  autoText: 'page numbers and other auto text',
  tableOfContents: 'tables of contents',
  person: 'people chips without a name or email',
  dateElement: 'date chips without display text',
  richLink: 'smart chips without a link',
  'table inside a table cell': 'table inside a table cell',
  'merged table cells': 'merged table cells',
};

/** Chip-fallback titles listed by name in a copy result; the rest are counted. */
const MAX_FALLBACK_TITLES = 10;

function plural(n: number, word: string): string {
  return `${n} ${word}${n !== 1 ? 's' : ''}`;
}

const PRESERVE_TAB_COPY_SOURCE = 'Do not delete or reset the source until the copy is confirmed.';
const ALWAYS_NOT_COPIED = 'headers and footers, sub-tabs';

/**
 * Result of copy_workspace_document_tab: what was copied, the verification
 * outcome, what fell back or was left out, and the cost. Titles, paths and
 * chip titles are document content, so the whole result is enveloped.
 */
function formatTabCopyReport(data: TabCopyResponse) {
  const lines: string[] = [];
  let differences: string | undefined;
  const into = data.mode === 'new' ? 'new' : 'existing (cleared first)';
  lines.push(
    `Copied tab "${data.source.path}" [${data.source.tabId}] into ${into} tab "${data.target.path}" [${data.target.tabId}].`
  );

  const v = data.verification;
  if (v.passed) {
    let line =
      `Verification: passed — ${plural(v.checkedParagraphs, 'paragraph')}, ${plural(v.tables, 'table')}, ${plural(v.lists, 'list')} checked: ` +
      'text, heading types, paragraph formatting, bullets, list grouping and table shapes match the source ' +
      '(bold/links and table cell styles are not checked).';
    if (v.placeholders > 0) {
      line += ` ${v.placeholders} placeholder(s) stand in for elements that could not be copied (see Not copied).`;
    }
    lines.push(line);
  } else {
    const places = v.mismatches.map((mismatch) =>
      mismatch.tableIndex !== undefined
        ? `table ${mismatch.tableIndex + 1} ${mismatch.kind}`
        : mismatch.paragraphIndex !== undefined
          ? `paragraph ${mismatch.paragraphIndex + 1} ${mismatch.kind}`
          : mismatch.kind
    );
    // Verification keeps only the first few mismatches; say so when there are more.
    const where = places.length === 0
      ? 'first: unknown'
      : `${places.length < v.mismatchCount ? 'first: ' : ''}${places.join(', ')}`;
    differences = `${plural(v.mismatchCount, 'difference')} (${where})`;
    const kept =
      data.mode === 'new'
        ? ` The new tab "${data.target.path}" [${data.target.tabId}] was kept so it can be checked. If it isn't usable, delete it with delete_workspace_document_tab before copying again with the same title.`
        : ` Tab "${data.target.path}" [${data.target.tabId}] was kept as copied so it can be checked; its earlier content can be restored from the document's version history.`;
    lines.push(
      `Verification: FAILED — ${differences}.${kept} ${PRESERVE_TAB_COPY_SOURCE}`
    );
  }

  const fallbacks = data.chipFallbacks.length;
  if (data.chipsCopied > 0 || fallbacks > 0) {
    let line = `${plural(data.chipsCopied, 'smart chip')} copied`;
    if (fallbacks > 0) {
      const shown = data.chipFallbacks.slice(0, MAX_FALLBACK_TITLES).map((chip) => `"${chip.title}"`).join(', ');
      const more = fallbacks > MAX_FALLBACK_TITLES ? `, and ${fallbacks - MAX_FALLBACK_TITLES} more` : '';
      line += `; ${fallbacks} replaced by titled links because you can't open these files: ${shown}${more}`;
    }
    lines.push(`${line}.`);
  }
  const { people, dates } = data.convertedToText;
  if (people > 0 || dates > 0) {
    lines.push(`${people} people and ${dates} dates copied as text.`);
  }
  if (data.namedStylesCopied > 0) {
    lines.push(`Named styles copied: ${data.namedStylesCopied}.`);
  }

  const notCopied = [ALWAYS_NOT_COPIED];
  for (const [kind, count] of Object.entries(data.notCopied)) {
    notCopied.push(`${NOT_COPIED_LABELS[kind] ?? kind} (${count})`);
  }
  const lost = Object.keys(data.notCopied).length > 0
    ? ' Check these can be lost before deleting or resetting the source.'
    : '';
  lines.push(`Not copied: ${notCopied.join(', ')}.${lost}`);
  if (data.notes.length > 0) {
    lines.push(`Notes: ${data.notes.join('; ')}.`);
  }
  lines.push(`Requests: ${data.requests} in ${data.rounds} rounds; took ${(data.durationMs / 1000).toFixed(1)}s.`);

  const text = wrapUntrustedContent(lines.join('\n'), `google-workspace:docs:tab-copy/${data.documentId}`);
  return { text, differences };
}

export function formatTabCopyAsText(data: TabCopyResponse): string {
  return formatTabCopyReport(data).text;
}

/**
 * Copy one tab's content into a new tab or into an existing tab (cleared first)
 */
export async function handleCopyDocumentTab(args: CopyDocumentTabArgs): Promise<McpToolResponse | string | object> {
  const accountManager = getAccountManager();
  const rawArgs = args as unknown as Record<string, unknown>;
  const documentId = readAliasedString(rawArgs, 'document_id', 'documentId');
  const sourceTabId = readAliasedString(rawArgs, 'source_tab_id', 'sourceTabId');
  const targetTabId = readAliasedString(rawArgs, 'target_tab_id', 'targetTabId');
  const newTabTitle = readAliasedString(rawArgs, 'new_tab_title', 'newTabTitle');
  const newTabParentId = readAliasedString(rawArgs, 'new_tab_parent_id', 'newTabParentId');
  const newTabPosition = readAliasedNumber(rawArgs, 'new_tab_position', 'newTabPosition');

  const email = await resolveEmail(args);

  return await accountManager.withTokenRenewal(email, async () => {
    const driveService = await getDriveService();
    // Same account as the copy; a link that isn't a Drive file can't be checked, so it becomes a titled link.
    const checkChip = (uri: string): Promise<boolean> => {
      const fileId = idFromUri(uri);
      return fileId ? driveService.checkFileAccess(email, fileId) : Promise.resolve(false);
    };

    const result = await getDocsService().copyTab(
      email,
      {
        documentId: documentId as string,
        sourceTabId: sourceTabId as string,
        ...(targetTabId !== undefined ? { targetTabId } : {}),
        ...(newTabTitle !== undefined ? { newTabTitle } : {}),
        ...(newTabParentId !== undefined ? { newTabParentId } : {}),
        ...(newTabPosition !== undefined ? { newTabPosition } : {}),
      },
      checkChip
    );

    if (!result.success || !result.data) {
      const failure = operationFailure(result, result.error || 'Failed to copy document tab');
      if (result.status !== undefined) Object.assign(failure, { status: result.status });
      throw preserveGoogleRetryDecision(failure, result);
    }
    const data = result.data as TabCopyResponse;
    const { text, differences } = formatTabCopyReport(data);
    if (!data.verification.passed) {
      const newTab = data.mode === 'new';
      const restoreEarlierContent = "Restore its earlier content from the document's version history if needed.";
      const kept = newTab
        ? "The new tab was kept so you can check it. If it isn't usable, delete it before copying again with the same title."
        : `The copy replaced the existing tab's previous content. ${restoreEarlierContent}`;
      const omissions = [ALWAYS_NOT_COPIED];
      let otherElements = 0;
      for (const [kind, count] of Object.entries(data.notCopied)) {
        if (Object.hasOwn(NOT_COPIED_LABELS, kind)) {
          omissions.push(`${NOT_COPIED_LABELS[kind]} (${count})`);
        } else {
          otherElements += count;
        }
      }
      if (otherElements > 0) omissions.push(`other elements (${otherElements})`);
      const fallbacks = data.chipFallbacks.length;
      const guidance = [
        kept,
        ...(fallbacks > 0 ? [`The copy replaced ${plural(fallbacks, 'smart chip')} with links.`] : []),
        PRESERVE_TAB_COPY_SOURCE,
        ...(omissions.length > 1 ? ['Check what was left out.'] : []),
      ].join(' ');
      const summary = 'The tab copy did not match the source. Found';
      const omissionText = `Not copied: ${omissions.join(', ')}.`;
      const withLocations = `${summary} ${differences?.replaceAll('paragraphStyle.', '')}. ${guidance} ${omissionText}`;
      const withoutLocations = `${summary} ${plural(data.verification.mismatchCount, 'difference')}. ${guidance}`;
      // The host shows at most 500 characters. Prefer the advice and exclusions to locations.
      const error = withLocations.length <= 500 ? withLocations : `${withoutLocations} ${omissionText}`;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: error.length <= 500 ? error : `${withoutLocations} Not copied: ${ALWAYS_NOT_COPIED} and other items. See the copy report for counts by kind.`,
            ok: false,
            code: 'DOCS_COPY_VERIFICATION_FAILED',
            resolution: `${newTab
              ? "Check the retained new tab. If it isn't usable, delete it with delete_workspace_document_tab before copying again with the same title."
              : `Check the existing target tab. ${restoreEarlierContent}`} ${PRESERVE_TAB_COPY_SOURCE}`,
            detail: text,
          }),
        }],
        isError: true,
        _meta: {},
      } satisfies McpToolResponse;
    }
    return text;
  });
}
