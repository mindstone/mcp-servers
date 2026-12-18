import seedsJson from './seeds.json' with { type: 'json' };
import aliases from './argument-aliases.json' with { type: 'json' };

export type Args = Record<string, unknown>;
export type Seed = {
  tool: string;
  domain: string;
  guard: string | null;
  checked: string[];
  args: Args;
  values?: Partial<Record<string, string[]>>;
};
export const seeds: Seed[] = seedsJson;

type Variant = { label: string; args: Args; full?: boolean };
type Field = { path: (string | number)[]; value: unknown };
const argumentAliases: Record<string, string> = aliases;
const nestedKeys: Record<string, string[]> = {
  assertDriveFileListArgs: ['options.folderId', 'options.query', 'options.pageSize', 'options.orderBy', 'options.fields', 'options.driveId', 'options.corpora'],
  assertDriveSearchArgs: ['options.fullText', 'options.mimeType', 'options.folderId', 'options.trashed', 'options.query', 'options.pageSize', 'options.driveId', 'options.corpora'],
  assertDriveUploadArgs: ['options.name', 'options.content', 'options.mimeType', 'options.parents'],
  assertDrivePermissionArgs: ['options.fileId', 'options.role', 'options.type', 'options.emailAddress', 'options.domain', 'options.allowFileDiscovery'],
  assertManageLabelParams: ['data.name', 'data.messageListVisibility', 'data.labelListVisibility'],
  assertManageLabelFilterParams: ['data.criteria', 'data.actions', 'data.actions.addLabel'],
  assertManageDraftParams: ['data.to', 'data.subject', 'data.body', 'data.cc', 'data.bcc', 'data.isHtml', 'data.attachments', 'data.replyToMessageId', 'data.threadId', 'data.references', 'data.inReplyTo'],
  assertBatchUpdateDocumentArgs: ['requests.0', 'write_control.requiredRevisionId'],
  assertBatchUpdatePresentationArgs: ['requests.0', 'write_control.requiredRevisionId'],
  assertBatchUpdateSpreadsheetValuesArgs: ['data.0.range', 'data.0.values', 'data.0.values.0'],
  assertAppendSpreadsheetArgs: ['values.0'],
  assertUpdateSpreadsheetValuesArgs: ['values.0'],
  assertFormatSpreadsheetCellsArgs: ['text_color', 'background_color', 'border_color'].flatMap(color =>
    ['red', 'green', 'blue', 'alpha'].map(channel => color + '.' + channel)),
};

const extraEnums: Record<string, string[]> = {
  'options.format': ['minimal', 'metadata', 'full'],
  'options.sortOrder': ['asc', 'desc'],
  'options.corpora': ['user', 'drive', 'allDrives'],
  'options.role': ['owner', 'organizer', 'fileOrganizer', 'writer', 'commenter', 'reader'],
  'options.type': ['user', 'group', 'domain', 'anyone'],
  'data.messageListVisibility': ['show', 'hide'],
  'data.labelListVisibility': ['labelShow', 'labelHide', 'labelShowIfUnread'],
  'data.message_list_visibility': ['show', 'hide'],
  'data.label_list_visibility': ['labelShow', 'labelHide', 'labelShowIfUnread'],
  'data.criteria.size.operator': ['larger', 'smaller'],
  'reminders.overrides.0.method': ['popup', 'email'],
  message_list_visibility: ['show', 'hide'],
  label_list_visibility: ['labelShow', 'labelHide', 'labelShowIfUnread'],
};

const atoms: Record<string, unknown> = {
  null: null, emptyString: '', otherString: 'different-sample', zero: 0, negative: -1,
  fraction: 0.5, largeNumber: Number.MAX_VALUE, true: true, false: false,
  emptyObject: {}, emptyArray: [], numberArray: [3], stringArray: ['another-sample'],
  mixedArray: ['another-sample', 3, null], objectArray: [{}], nestedArray: [[{}]],
};

function fields(args: Args): Field[] {
  function walk(value: unknown, path: Field['path']): Field[] {
    const current = [{ path, value }];
    if (Array.isArray(value)) {
      return value.length ? [...current, ...walk(value[0], [...path, 0])] : current;
    }
    if (value !== null && typeof value === 'object') {
      return [...current, ...Object.entries(value).flatMap(([key, child]) => walk(child, [...path, key]))];
    }
    return current;
  }
  return Object.entries(args).flatMap(([key, value]) => walk(value, [key]));
}

type Mutation = { field: Field; value?: unknown; omit?: boolean };
function change(input: Args, ...mutations: Mutation[]): Args {
  const args = structuredClone(input);
  for (const { field, value, omit } of mutations) {
    const node = field.path.slice(0, -1).reduce<unknown>((node, part) =>
      node && typeof node === 'object' ? (node as Record<string | number, unknown>)[part] : undefined, args);
    if (node === null || typeof node !== 'object') continue;
    const parent = node as Record<string | number, unknown>;
    const key = field.path.at(-1)!;
    if (omit && Array.isArray(parent) && typeof key === 'number') parent.splice(key, 1);
    else if (omit) delete parent[key];
    else parent[key] = structuredClone(value);
  }
  return args;
}

function nestedAndArrayCases(seed: Seed, discovered: Field[]): Variant[] {
  const { args, guard, tool } = seed;
  const rows: Variant[] = [];
  const objects = discovered.filter(({ value }) => value !== null && typeof value === 'object' && !Array.isArray(value));
  if (objects.length > 0) {
    const extras = objects.map(({ path }) => ({
      field: { path: [...path, 'extra_argument'], value: undefined },
      value: 'extra-sample',
    }));
    rows.push({ label: 'unknown key in each nested object', args: change(args, ...extras), full: true });
  }
  const arrays = discovered.filter(({ value }) => Array.isArray(value) && value.length > 0);
  if (tool === 'list_drive_files') {
    arrays.push({ path: ['options', 'orderBy'], value: ['name', 'modifiedTime desc'] });
  }
  for (const field of arrays) {
    const key = field.path.join('.');
    const [first, second = first] = field.value as unknown[];
    const nextItem = key === 'requests' && guard === 'assertBatchUpdateDocumentArgs'
      ? { insertText: { location: { index: 1 }, text: 'More sample text' } }
      : key === 'requests' && guard === 'assertBatchUpdatePresentationArgs'
        ? { createSlide: { objectId: 'another-slide' } }
        : second;
    // A valid singular message ID would mask an invalid plural list.
    const base = guard === 'assertGmailQuickActionArgs' ? { ...args, message_id: undefined } : args;
    for (const [label, item] of [
      ['two items', nextItem],
      ['null second item', null],
      ['invalid second item', 37],
    ] as const) {
      rows.push({ label: key + ' ' + label, args: change(base, { field, value: [first, item] }) });
    }
  }
  return rows;
}

export const fileOperands: Record<string, { location: (string | number)[]; rawPath: string }> = {
  send_workspace_email: { location: ['attachments', 0, 'path'], rawPath: 'send.txt' },
  create_workspace_draft: { location: ['attachments', 0, 'path'], rawPath: 'create-draft.txt' },
  update_workspace_draft: { location: ['attachments', 0, 'path'], rawPath: 'update-draft.txt' },
  manage_workspace_draft: { location: ['data', 'attachments', 0, 'path'], rawPath: 'manage-draft.txt' },
};

export function readMeta(tool: string) {
  const operand = fileOperands[tool];
  return { 'files/readMode': operand ? {
    version: 1, mode: 'central',
    reads: [{ ...operand, canonicalPath: '/synthetic/workspace/' + operand.rawPath }],
  } : { version: 1, mode: 'standalone' } };
}

function specialCases(seed: Seed): Variant[] {
  const { args, tool, guard } = seed;
  const make = (label: string, patch: Args, full = false): Variant => ({ label, args: { ...args, ...patch }, full });
  const result: Variant[] = [];
  if (tool === 'list_drive_files') result.push(make('null options after invalid email', { options: null, email: 3 }));
  if (guard === 'assertGmailQuickActionArgs') {
    const { message_id: _singular, ...plural } = args;
    for (const message_ids of [[], ['another-sample'], ['another-sample', 3]]) {
      result.push({ label: 'plural only ' + JSON.stringify(message_ids), args: { ...plural, message_ids } });
    }
  }
  if (tool === 'get_workspace_slide') {
    result.push(make('index alone', { slide_id: undefined, slide_index: 0 }));
    result.push(make('both targets', { slide_index: 0 }));
    result.push(make('neither target', { slide_id: undefined, slide_index: undefined }));
  }
  if (['assertDuplicateSpreadsheetSheetArgs', 'assertUpdateSpreadsheetSheetArgs', 'assertInsertSpreadsheetDimensionArgs'].includes(guard ?? '')) {
    result.push(make('neither sheet selector', { sheet_id: undefined, sheet_title: undefined }));
    result.push(make('noncanonical title variant', { new_title: undefined, newTitle: 3 }));
  }
  if (tool === 'read_workspace_spreadsheet_values') {
    for (const [canonical, legacy] of [['max_rows', 'maxRows'], ['max_cols', 'maxCols']]) {
      for (const key of [canonical, legacy]) {
        // The guard has a lower bound but no upper bound for JSON numbers.
        for (const limit of [0, 1, Number.MAX_VALUE]) {
          result.push(make(key + ' boundary ' + limit, { [canonical]: undefined, [key]: limit }));
        }
      }
    }
    result.push(make('both invalid limits', { max_rows: 0, max_cols: 0.5 }));
    result.push(make('invalid limits and no range', { max_rows: '2', max_cols: false, range: undefined }));
    result.push(make('invalid legacy limits behind canonical null', { max_rows: null, maxRows: -1, max_cols: null, maxCols: 0 }, true));
  }
  if (tool === 'copy_workspace_document_tab') {
    result.push(make('both targets unchecked here', { target_tab_id: 'target-sample' }));
    result.push(make('neither target unchecked here', { new_tab_title: undefined }));
  }
  if (tool === 'manage_workspace_draft') {
    result.push(make('actual guard action read', { action: 'read' }));
  }
  if (tool === 'batch_update_workspace_spreadsheet_values') {
    const [first] = args.data as Args[];
    result.push(make('data invalid second range', { data: [first, { ...first, range: 37 }] }));
    result.push(make('data invalid second values', { data: [first, { ...first, values: [37] }] }));
  }
  if (guard === 'assertSendEmailArgs' || guard === 'assertManageDraftParams' ||
      tool === 'create_workspace_draft' || tool === 'update_workspace_draft') {
    const inline = { content: 'YQ==', name: 'example.txt' };
    const variants: Record<string, unknown> = {
      'attachment path only': [{ path: 'example.txt' }],
      'attachment content only': [inline],
      'attachment content with mistyped mimeType': [{ ...inline, mimeType: 37 }],
      'attachment content with mistyped size': [{ ...inline, size: '1' }],
      'attachment content with mistyped id': [{ ...inline, id: 37 }],
      'attachment content missing name': [{ content: 'YQ==' }],
      'attachment nonstring path with content': [{ path: false, content: 'YQ==', name: 'example.txt' }],
      'attachment path with mistyped optional size': [{ path: 'example.txt', content: 'YQ==', name: 'example.txt', size: '1' }],
      'attachment path with bad digest': [{ path: 'example.txt', name: 'example.txt', expected_sha256: 'bad-digest' }],
    };
    for (const [label, attachments] of Object.entries(variants)) {
      result.push(make(label, guard === 'assertManageDraftParams' ? { data: { ...args.data as Args, attachments } } : { attachments }));
    }
  }
  if (tool === 'send_workspace_email') {
    const verified = { path: 'send.txt', name: 'send.txt', expected_sha256: 'a'.repeat(64) };
    result.push(make('attachment verified shape', { attachments: [verified] }, true));
    result.push(make('invalid digest in second attachment', { attachments: [{ content: 'YQ==', name: 'example.txt' }, { ...verified, expected_sha256: 'invalid' }] }));
    result.push(make('valid expected-reply pair', { expected_thread_id: 'thread-sample' }));
    result.push(make('valid expected-reply pair via legacy argument', { expected_thread_id: 'thread-sample', reply_to_message_id: undefined, replyToMessageId: 'message-sample' }));
    result.push(make('expected reply wins over attachment and guard', { expected_thread_id: ' ', to: 3, attachments: [{ expected_sha256: 'bad-digest' }] }));
    result.push(make('attachment refusal wins over guard', { expected_thread_id: 'thread-sample', to: 3, attachments: [{ expected_sha256: 'bad-digest' }] }));
  }
  for (const key of ['event_id', 'calendar_id', 'tab_id', 'source_tab_id', 'attendees']) {
    if (!(key in args)) continue;
    const wrapped = '<untrusted-content source="example.com">id-sample</untrusted-content>';
    result.push(make('enveloped ' + key, { [key]: key === 'attendees' ? [{ email: wrapped }, wrapped] : wrapped }, true));
  }
  if (tool === 'get_workspace_calendar_event') {
    const wrapped = '<untrusted-content source="example.com">event-sample</untrusted-content>';
    result.push(make('only the enveloped ID is unwrapped', { eventId: wrapped, event_id: undefined, extra_argument: wrapped }, true));
  }
  if (['assertBatchUpdateDocumentArgs', 'assertBatchUpdatePresentationArgs'].includes(guard ?? '')) {
    result.push(make('enveloped nested ids', { requests: [{ updateParagraphStyle: { range: { tabId: '<untrusted-content source="example.com">tab-sample</untrusted-content>' } } }] }, true));
  }
  return result;
}

export function variants(seed: Seed): Variant[] {
  const { args, checked, values } = seed;
  const discovered = fields(args);
  const nestedCases = nestedAndArrayCases(seed, discovered);
  const paths = new Set(discovered.map(field => field.path.join('.')));
  for (const key of [...checked, ...(nestedKeys[seed.guard ?? ''] ?? []), ...Object.keys(values ?? {})]) {
    if (!paths.has(key)) discovered.push({ path: key.split('.'), value: undefined });
  }
  // These prechecks and no-guard account tools also get probes without a published schema entry.
  if (seed.tool === 'send_workspace_email') discovered.push({ path: ['expected_thread_id'], value: undefined });
  const rows: Variant[] = [
    { label: 'seed', args, full: true },
    { label: 'empty arguments', args: {} },
    { label: 'ignored extra argument', args: { ...args, extra_argument: { nested: [1, null] } }, full: true },
    ...specialCases(seed),
    ...nestedCases,
  ];
  for (const field of discovered) {
    const key = field.path.join('.');
    const enums = values?.[key] ?? extraEnums[key] ?? [];
    const caseNearMiss = enums.map(value => value === value.toUpperCase() ? value.toLowerCase() : value.toUpperCase())
      .find(value => !enums.includes(value));
    const mutationValues = { ...atoms, ...Object.fromEntries(enums.map(value => ['enum ' + value, value])) };
    if (field.value !== undefined) rows.push({ label: key + ' omitted', args: change(args, { field, omit: true }) });
    for (const [label, value] of Object.entries(mutationValues)) {
      rows.push({ label: key + ' ' + label, args: change(args, { field, value }) });
    }
    const legacy = argumentAliases[key];
    if (caseNearMiss !== undefined) {
      rows.push({ label: key + ' enum case near miss', args: change(args, { field, value: caseNearMiss }) });
      if (legacy) rows.push({
        label: legacy + ' enum case near miss',
        args: change(args, { field, omit: true }, { field: { path: [legacy], value: undefined }, value: caseNearMiss }),
      });
    }
    if (!legacy) continue;
    const alias = { path: [legacy], value: field.value };
    const valid = field.value ?? args[legacy] ?? 'legacy-sample';
    const invalid = typeof valid === 'number' ? 'wrong-type' : 37;
    const aliasCases: [string, Mutation, Mutation][] = [
      ['legacy only', { field, omit: true }, { field: alias, value: valid }],
      ['canonical wins', { field, value: valid }, { field: alias, value: invalid }],
      ['canonical invalid', { field, value: invalid }, { field: alias, value: valid }],
      ['canonical null', { field, value: null }, { field: alias, value: valid }],
      ['legacy null alone', { field, omit: true }, { field: alias, value: null }],
      ['both valid and different', { field, value: valid }, { field: alias, value: typeof valid === 'string' ? 'legacy-different' : valid }],
    ];
    for (const [label, canonical, legacyMutation] of aliasCases) {
      rows.push({
        label: key + ' ' + label,
        args: change(args, canonical, legacyMutation),
        full: label === 'canonical null' || (label === 'legacy only' && valid !== null && typeof valid === 'object' && !Array.isArray(valid)),
      });
    }
  }
  return rows;
}

export function differentialVariants(seed: Seed): Variant[] {
  const base = variants(seed);
  const argsKey = (args: Args) => JSON.stringify(args);
  const unique = new Map(base.map(row => [argsKey(row.args), row]));
  // A fixed per-tool seed makes each domain reproducible independently.
  let state = 0x5eed1234;
  for (const char of seed.tool) state = Math.imul(state ^ char.charCodeAt(0), 0x01000193);
  const next = (length: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % length;
  };
  const top = [...new Set(base.flatMap(row => Object.keys(row.args)))];
  const values = [...Object.values(atoms), ...Object.values(seed.args)];
  const targetSize = Math.max(384, unique.size + 240);
  for (let index = 0; index < 800 && unique.size < targetSize; index++) {
    const source = base[next(base.length)];
    const mutations = Array.from({ length: 1 + next(3) }, () => ({
      field: { path: [top[next(top.length)]], value: undefined },
      value: values[next(values.length)],
      omit: next(6) === 0,
    }));
    const args = change(source.args, ...mutations);
    const key = argsKey(args);
    if (!unique.has(key)) unique.set(key, { label: 'combined ' + index, args });
  }
  return [...unique.values()];
}
