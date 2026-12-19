import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wrapUntrustedContent } from '../src/utils/untrusted-controls.js';
import { unwrapUntrusted } from '../src/utils/untrusted-content.js';
import type { LabelFilter } from '../src/modules/gmail/types.js';
import { mswServer } from './fixtures/setup.js';
import { cleanupToolServer, loadToolServer, TOOL_CALL_EMAIL } from './fixtures/tool-call.js';

const gmail = `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(TOOL_CALL_EMAIL)}`;
const filters = `${gmail}/settings/filters`;
const label = {
  id: 'Label_12',
  name: 'Projects',
  type: 'user',
  messageListVisibility: 'hide',
  labelListVisibility: 'labelShowIfUnread',
  color: { textColor: '#000000', backgroundColor: '#ffffff' },
};
const otherLabel = {
  id: 'Label_15',
  name: 'Newsletters',
  type: 'user',
  messageListVisibility: 'show',
  labelListVisibility: 'labelHide',
};
const filterId = 'Filter_21';
const providerCriteria = {
  from: 'alice@example.com OR bob@example.com',
  to: 'team@example.com',
  subject: 'Weekly update',
  query: 'agenda',
  negatedQuery: 'draft',
  hasAttachment: true,
  size: 1024,
  sizeComparison: 'larger',
};
const providerAction = { addLabelIds: [label.id, 'IMPORTANT'], removeLabelIds: ['UNREAD'] };
const actions = { addLabel: true, markImportant: true, markRead: true, archive: false };
const spreadsheetId = 'budget-sheet';
const sheets = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
const sheetTitle = 'Weekly Budget';
const sheetSource = `google-workspace:sheets:spreadsheet/${spreadsheetId}`;
const sheetUrl = `URL: https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

let call: Awaited<ReturnType<typeof loadToolServer>> | undefined;
const unmatched: string[] = [];

beforeEach(() => {
  unmatched.length = 0;
  mswServer.use(http.all('*', ({ request }) => {
    unmatched.push(`${request.method} ${new URL(request.url).pathname}`);
    return HttpResponse.error();
  }));
});

afterEach(() => {
  call = undefined;
  cleanupToolServer();
  expect(unmatched).toEqual([]);
});

async function callText(name: string, args: Record<string, unknown> = {}) {
  call ??= await loadToolServer();
  const result = await call(name, args);
  expect(unmatched).toEqual([]);
  expect(result.isError).not.toBe(true);
  expect(result.content).toEqual([{ type: 'text', text: expect.any(String) }]);
  return result.content[0].text;
}

function displayedGmailText(text: string) {
  const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return expect.stringMatching(new RegExp(
    `^<untrusted-content source="google-workspace:gmail:[^"]+">${literal}</untrusted-content>$`,
  ));
}

const displayedLabel = {
  ...label,
  name: displayedGmailText(label.name),
  color: {
    textColor: displayedGmailText(label.color.textColor),
    backgroundColor: displayedGmailText(label.color.backgroundColor),
  },
};
const displayedCriteria = {
  from: ['alice@example.com', 'bob@example.com'].map(displayedGmailText),
  to: [displayedGmailText(providerCriteria.to)],
  subject: displayedGmailText(providerCriteria.subject),
  hasWords: [displayedGmailText(providerCriteria.query)],
  doesNotHaveWords: [displayedGmailText(providerCriteria.negatedQuery)],
  hasAttachment: true,
  size: { operator: 'larger', size: 1024 },
};

function listLabels() {
  return http.get(`${gmail}/labels`, () => HttpResponse.json({ labels: [label, otherLabel] }));
}

function listFilters() {
  return http.get(filters, () => HttpResponse.json({
    filter: [{ id: filterId, criteria: providerCriteria, action: providerAction }],
  }));
}

describe('Gmail label and filter results', () => {
  it('displays label names and colors in a collection and preserves label controls', async () => {
    mswServer.use(listLabels());
    expect(JSON.parse(await callText('list_workspace_labels'))).toEqual({
      labels: [displayedLabel, { ...otherLabel, name: displayedGmailText(otherLabel.name) }],
    });
  });

  it('displays the single label in the same shape', async () => {
    mswServer.use(http.get(`${gmail}/labels/${label.id}`, () => HttpResponse.json(label)));
    expect(JSON.parse(await callText('get_workspace_label', { label_id: label.id }))).toEqual(displayedLabel);
  });

  it('displays provider filter criteria and preserves filter controls in a collection', async () => {
    mswServer.use(listFilters());
    expect(JSON.parse(await callText('list_workspace_label_filters', { label_id: label.id }))).toEqual({
      filters: [{ id: filterId, labelId: label.id, criteria: displayedCriteria, actions }],
    });
  });

  it('displays a single created filter and preserves its controls', async () => {
    mswServer.use(http.post(filters, () => HttpResponse.json({ id: filterId })));
    const result = JSON.parse(await callText('create_workspace_label_filter', {
      label_id: label.id,
      data: { criteria: { subject: providerCriteria.subject }, actions: { addLabel: true } },
    }));
    expect(result).toEqual({
      id: filterId,
      labelId: label.id,
      criteria: { subject: displayedGmailText(providerCriteria.subject) },
      actions: { addLabel: true },
    });
  });

  it('keeps the existing success result for empty provider deletes', async () => {
    const deleted: string[] = [];
    mswServer.use(
      http.delete(`${gmail}/labels/${label.id}`, () => {
        deleted.push(label.id);
        return new HttpResponse(null, { status: 204 });
      }),
      http.delete(`${filters}/${filterId}`, () => {
        deleted.push(filterId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const success = { status: 'success', message: 'Operation completed successfully' };
    expect(JSON.parse(await callText('delete_workspace_label', { label_id: label.id }))).toEqual(success);
    expect(JSON.parse(await callText('delete_workspace_label_filter', { filter_id: filterId }))).toEqual(success);
    expect(deleted).toEqual([label.id, filterId]);
  });
});

describe('Gmail displayed metadata round trips', () => {
  it('copies a listed label name and both colors into a label edit', async () => {
    const bodies: unknown[] = [];
    mswServer.use(listLabels(), http.patch(`${gmail}/labels/${label.id}`, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(label);
    }));
    const { labels } = JSON.parse(await callText('list_workspace_labels')) as { labels: (typeof label)[] };
    const { id, name, color, messageListVisibility, labelListVisibility } = labels[0];
    await callText('update_workspace_label', {
      label_id: id,
      data: { name, color, messageListVisibility, labelListVisibility },
    });
    expect(bodies).toEqual([{
      name: label.name,
      color: label.color,
      messageListVisibility: label.messageListVisibility,
      labelListVisibility: label.labelListVisibility,
    }]);
  });

  it('copies listed label names into the existing include and exclude search inputs', async () => {
    const queries: (string | null)[] = [];
    mswServer.use(listLabels(), http.get('https://gmail.googleapis.com/gmail/v1/users/me/messages', ({ request }) => {
      queries.push(new URL(request.url).searchParams.get('q'));
      return HttpResponse.json({ messages: [], resultSizeEstimate: 0 });
    }));
    const { labels } = JSON.parse(await callText('list_workspace_labels')) as { labels: (typeof otherLabel)[] };
    expect(await callText('search_workspace_emails', {
      labels: [labels[0].name],
      search: { excludeLabels: [labels[1].name] },
    })).toBe('No emails found matching your search criteria.');
    expect(queries).toEqual(['label:Projects -label:Newsletters']);
  });

  it('copies all listed filter criteria into an edit with the same provider parameters', async () => {
    const writes: string[] = [];
    const bodies: unknown[] = [];
    mswServer.use(
      listFilters(),
      http.delete(`${filters}/${filterId}`, () => {
        writes.push('delete');
        return new HttpResponse(null, { status: 204 });
      }),
      http.post(filters, async ({ request }) => {
        writes.push('create');
        bodies.push(await request.json());
        return HttpResponse.json({ id: 'Filter_22' });
      }),
    );
    const listed = JSON.parse(await callText('list_workspace_label_filters')) as { filters: LabelFilter[] };
    const [existing] = listed.filters;
    await callText('update_workspace_label_filter', {
      filter_id: existing.id,
      label_id: existing.labelId,
      data: { criteria: existing.criteria, actions: existing.actions },
    });
    expect(writes).toEqual(['delete', 'create']);
    expect(bodies).toEqual([{ criteria: providerCriteria, action: { ...providerAction, forward: null } }]);
  });
});

describe('Sheets write results', () => {
  it('displays an append warning with the provider tab title and preserves the success text and counts', async () => {
    mswServer.use(
      http.get(sheets, ({ request }) => {
        const range = new URL(request.url).searchParams.get('ranges');
        if (range === null) {
          return HttpResponse.json({
            sheets: [{ properties: { title: sheetTitle, sheetId: 1, gridProperties: { rowCount: 2, columnCount: 2 } } }],
          });
        }
        expect(range).toBe("'Weekly Budget'!B1:B2");
        return HttpResponse.json({
          sheets: [{ data: [{ startRow: 1, startColumn: 1, rowData: [
            { values: [{ userEnteredValue: { formulaValue: '=B1' } }] },
          ] }] }],
        });
      }),
      http.post(`${sheets}/values/:range`, ({ params }) => {
        expect(params.range).toBe('B1:B2:append');
        return HttpResponse.json({ updates: { updatedCells: 2, updatedRows: 2 } });
      }),
    );
    const text = await callText('append_to_workspace_spreadsheet', {
      spreadsheet_id: spreadsheetId, range: 'B1:B2', values: [[12], [15]],
    });
    const [success, warning] = text.split('\n\nWarnings:\n');
    const detail = "- Possible formula opportunity: column B appears to use a fill-down formula in 'Weekly Budget'!B2. New row(s) 3-4 will break the pattern. Consider extending the formula range or copying the formula.";
    expect(success).toBe(`Append completed successfully!\n\n${sheetUrl}\nUpdated cells: 2\nUpdated rows: 2`);
    expect(unwrapUntrusted(warning)).toBe(detail);
    expect(warning).toBe(wrapUntrustedContent(detail, sheetSource));
  });

  it('displays an update warning and preserves the success text and counts', async () => {
    mswServer.use(
      http.get(sheets, () => HttpResponse.json({ sheets: [{ properties: { title: sheetTitle, sheetId: 1 } }] })),
      http.get(`${sheets}/values/:range`, ({ params }) => {
        expect(params.range).toBe("'Weekly Budget'!A1:A2");
        return HttpResponse.json({ values: [[4], [6]] });
      }),
      http.put(`${sheets}/values/:range`, ({ params }) => {
        expect(params.range).toBe("'Weekly Budget'!A3");
        return HttpResponse.json({ updatedCells: 1, updatedRows: 1 });
      }),
    );
    const text = await callText('update_workspace_spreadsheet_values', {
      spreadsheet_id: spreadsheetId, range: "'Weekly Budget'!A3", values: [[10]],
    });
    const [success, warning] = text.split('\n\nWarnings:\n');
    const detail = "- Possible formula opportunity: 'Weekly Budget'!A3 = 10 equals SUM of A1:A2. Consider =SUM(A1:A2).";
    expect(success).toBe(`Update completed successfully!\n\n${sheetUrl}\nUpdated cells: 1\nUpdated rows: 1`);
    expect(unwrapUntrusted(warning)).toBe(detail);
    expect(warning).toBe(wrapUntrustedContent(detail, sheetSource));
  });

  it('displays a batch update warning and preserves the success text and totals', async () => {
    const range = "'Weekly Budget'!A3";
    const data = [{ range, values: [[10]] }];
    mswServer.use(
      http.get(sheets, ({ request }) => {
        expect(new URL(request.url).searchParams.get('ranges')).toBe(range);
        return HttpResponse.json({ sheets: [{ properties: { title: sheetTitle, sheetId: 1 } }] });
      }),
      http.get(`${sheets}/values/:range`, ({ params }) => {
        expect(params.range).toBe("'Weekly Budget'!A1:A2");
        return HttpResponse.json({ values: [[4], [6]] });
      }),
      http.post(`${sheets}/values:batchUpdate`, async ({ request }) => {
        expect(await request.json()).toEqual({ valueInputOption: 'USER_ENTERED', data });
        return HttpResponse.json({ totalUpdatedCells: 1, totalUpdatedRows: 1, totalUpdatedSheets: 1 });
      }),
    );
    const text = await callText('batch_update_workspace_spreadsheet_values', { spreadsheet_id: spreadsheetId, data });
    const [success, warning] = text.split('\n\nWarnings:\n');
    const detail = "- Possible formula opportunity: 'Weekly Budget'!A3 = 10 equals SUM of A1:A2. Consider =SUM(A1:A2).";
    expect(success).toBe([
      'Batch update completed successfully!', '',
      `Spreadsheet: https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      `Ranges updated: ${range}`, 'Total cells updated: 1', 'Total rows updated: 1', 'Total sheets affected: 1',
    ].join('\n'));
    expect(warning).toBe(wrapUntrustedContent(detail, sheetSource));
  });

  it('displays the resolved cleared range from the provider and preserves the success text', async () => {
    const clearedRange = "'Weekly Budget'!A1:A2";
    mswServer.use(http.post(`${sheets}/values/:range`, ({ params }) => {
      expect(params.range).toBe('A1:A2:clear');
      return HttpResponse.json({ clearedRange });
    }));
    const text = await callText('clear_workspace_spreadsheet_values', {
      spreadsheet_id: spreadsheetId, range: 'A1:A2',
    });
    const [success, range] = text.split('\nCleared range: ');
    expect(success).toBe(`Clear completed successfully!\n\n${sheetUrl}`);
    expect(unwrapUntrusted(range)).toBe(clearedRange);
    expect(range).toBe(wrapUntrustedContent(clearedRange, sheetSource));
  });
});
