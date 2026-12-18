import { z } from 'zod';
import {
  handleReadDocument,
  handleCreateDocument,
  handleAppendDocument,
  handleReplaceDocument,
  handleFindAndReplace,
  handleExtractDocumentId,
  handleListDocumentTabs,
  handleBatchUpdateDocument,
  handleAddDocumentTab,
  handleUpdateDocumentTab,
  handleDeleteDocumentTab,
  handleInsertDocumentText,
  handleCopyDocumentTab
} from '../docs-handlers.js';
import { aliased, emailShape, string, number, boolean, batchRequests, writeControl } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

export const readDocumentSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  max_chars: number.optional(),
  return_json: boolean.optional(),
  tab_id: string.optional(),
  all_tabs: boolean.optional(),
}), {
  document_id: 'documentId',
  max_chars: 'maxChars',
  return_json: 'returnJson',
  tab_id: 'tabId',
  all_tabs: 'allTabs',
});

const createDocumentSchema = z.object({
  ...emailShape,
  title: string,
  content: string.optional(),
});

export const appendDocumentSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  text: string,
  tab_id: string.optional(),
}), { document_id: 'documentId', tab_id: 'tabId' });

export const replaceDocumentSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  content: string,
  tab_id: string.optional(),
}), { document_id: 'documentId', tab_id: 'tabId' });

export const findReplaceSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  find_text: string,
  replace_text: string,
  match_case: boolean.optional(),
  tab_id: string.optional(),
}), {
  document_id: 'documentId',
  find_text: 'findText',
  replace_text: 'replaceText',
  match_case: 'matchCase',
  tab_id: 'tabId',
});

const extractIdSchema = z.object({
  input: string,
});

export const listTabsSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  include_word_count: boolean.optional(),
  return_json: boolean.optional(),
}), { document_id: 'documentId', include_word_count: 'includeWordCount', return_json: 'returnJson' });

const batchUpdateDocumentSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  requests: batchRequests,
  write_control: writeControl.optional(),
  return_json: boolean.optional(),
}), { document_id: 'documentId', write_control: 'writeControl', return_json: 'returnJson' });

export const addDocumentTabSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  title: string,
  parent_tab_id: string.optional(),
  position: number.optional(),
}), { document_id: 'documentId', parent_tab_id: 'parentTabId' });

export const updateDocumentTabSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  tab_id: string,
  title: string.optional(),
  parent_tab_id: string.optional(),
  position: number.optional(),
}), { document_id: 'documentId', tab_id: 'tabId', parent_tab_id: 'parentTabId' });

export const deleteDocumentTabSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  tab_id: string,
  delete_sub_tabs: boolean.optional(),
}), { document_id: 'documentId', tab_id: 'tabId', delete_sub_tabs: 'deleteSubTabs' });

export const insertDocumentTextSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  tab_id: string.optional(),
  anchor_text: string,
  position: string.optional(),
  text: string,
  match_case: boolean.optional(),
  expect_empty_paragraph: boolean.optional(),
}), {
  document_id: 'documentId',
  tab_id: 'tabId',
  anchor_text: 'anchorText',
  match_case: 'matchCase',
  expect_empty_paragraph: 'expectEmptyParagraph',
});

const copyDocumentTabSchema = aliased(z.object({
  ...emailShape,
  document_id: string,
  source_tab_id: string,
  target_tab_id: string.optional(),
  new_tab_title: string.optional(),
  new_tab_parent_id: string.optional(),
  new_tab_position: number.optional(),
}), {
  document_id: 'documentId',
  source_tab_id: 'sourceTabId',
  target_tab_id: 'targetTabId',
  new_tab_title: 'newTabTitle',
  new_tab_parent_id: 'newTabParentId',
  new_tab_position: 'newTabPosition',
});

export function registerDocs(register: RegisterTool): void {
  register('read_workspace_document', readDocumentSchema,
    'Invalid read document parameters. Required: email, document_id',
    handleReadDocument);
  register('create_workspace_document', createDocumentSchema,
    'Invalid create document parameters. Required: email, title',
    handleCreateDocument);
  register('append_to_workspace_document', appendDocumentSchema,
    'Invalid append document parameters. Required: email, document_id, text',
    handleAppendDocument);
  register('replace_workspace_document', replaceDocumentSchema,
    'Invalid replace document parameters. Required: email, document_id, content',
    handleReplaceDocument);
  register('find_and_replace_workspace_document', findReplaceSchema,
    'Invalid find/replace parameters. Required: email, document_id, find_text, replace_text',
    handleFindAndReplace);
  register('extract_workspace_document_id', extractIdSchema,
    'Invalid extract ID parameters. Required: input',
    handleExtractDocumentId);
  register('list_workspace_document_tabs', listTabsSchema,
    'Invalid list tabs parameters. Required: email, document_id',
    handleListDocumentTabs);
  register('batch_update_workspace_document', batchUpdateDocumentSchema,
    'Invalid batch update document parameters. Required: document_id, requests (non-empty array of objects)',
    handleBatchUpdateDocument);
  register('add_workspace_document_tab', addDocumentTabSchema,
    'Invalid add document tab parameters. Required: document_id, title. Optional: parent_tab_id (string), position (number)',
    handleAddDocumentTab);
  register('update_workspace_document_tab', updateDocumentTabSchema,
    'Invalid update document tab parameters. Required: document_id, tab_id. Optional: title (string), parent_tab_id (string), position (number)',
    handleUpdateDocumentTab);
  register('delete_workspace_document_tab', deleteDocumentTabSchema,
    'Invalid delete document tab parameters. Required: document_id, tab_id. Optional: delete_sub_tabs (boolean)',
    handleDeleteDocumentTab);
  register('insert_workspace_document_text', insertDocumentTextSchema,
    'Invalid insert document text parameters. Required: document_id, anchor_text, text. Optional: tab_id (string), position ("after" | "before" | "next_paragraph_start"), match_case (boolean), expect_empty_paragraph (boolean)',
    handleInsertDocumentText);
  register('copy_workspace_document_tab', copyDocumentTabSchema,
    'Invalid copy document tab parameters. Required: document_id, source_tab_id, and either target_tab_id or new_tab_title. Optional with new_tab_title: new_tab_parent_id (string), new_tab_position (number)',
    handleCopyDocumentTab);
}
