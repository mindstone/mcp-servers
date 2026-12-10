/**
 * Tool-definition contract tests: destructive annotations on mutating tools and
 * pre-network input validation.
 *
 * Drives the real MCP server from `src/index.ts` over an in-memory transport —
 * no sidecar involved. Validation failures must surface as "Input validation
 * error" results BEFORE the handler relays anything to the Office sidecar;
 * the discriminator for "validation passed" is a sidecar-lifecycle error
 * instead (no sidecar is configured in this test environment).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { __test: hooks } = await import('../src/index.js');

const serverModule = (await import('../src/index.js')) as unknown as {
  __test: {
    server: {
      connect: (transport: unknown) => Promise<void>;
      close: () => Promise<void>;
    };
  };
};

const MUTATING_TOOLS = [
  'rebel_office_word_update_table_cell',
  'rebel_office_word_apply_style',
  'rebel_office_excel_create_pivot_table',
  'rebel_office_excel_refresh_pivot_table',
  'rebel_office_powerpoint_apply_layout',
  'rebel_office_powerpoint_format_shape',
  'rebel_office_powerpoint_delete_shape',
] as const;

let client: Client;

beforeAll(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await serverModule.__test.server.connect(serverTransport);
  client = new Client({ name: 'tool-definitions-test', version: '0.0.0' });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await serverModule.__test.server.close();
});

describe('mutating tool annotations', () => {
  it.each(MUTATING_TOOLS.map((name) => [name] as const))(
    '%s advertises destructiveHint: true',
    async (name) => {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === name);
      expect(tool, `tool ${name} registered`).toBeDefined();
      expect(tool!.annotations?.readOnlyHint).toBe(false);
      expect(tool!.annotations?.destructiveHint).toBe(true);
    },
  );
});

describe('pre-network input validation', () => {
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
    return { isError: result.isError === true, text };
  };

  it('uses app all on setup validation errors', async () => {
    const result = await callTool('rebel_office_setup', { action: 'bogus' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({
      ok: false, app: 'all', action: 'setup', error: { code: 'INVALID_ARGUMENT' },
    });
  });

  it.each([
    [
      'apply_style: searchText target without searchText',
      'rebel_office_word_apply_style',
      { style: 'Heading 1', target: { type: 'searchText' } },
    ],
    [
      'apply_style: searchText target with empty searchText',
      'rebel_office_word_apply_style',
      { style: 'Heading 1', target: { type: 'searchText', searchText: '' } },
    ],
    [
      'apply_style: paragraphRange target without startParagraph',
      'rebel_office_word_apply_style',
      { style: 'Heading 1', target: { type: 'paragraphRange' } },
    ],
    [
      'delete_shape: shapeId target without shapeId',
      'rebel_office_powerpoint_delete_shape',
      { slideIndex: 1, target: { type: 'shapeId' } },
    ],
    [
      'format_shape: placeholder target without placeholder',
      'rebel_office_powerpoint_format_shape',
      { slideIndex: 1, target: { type: 'placeholder' }, formatting: { name: 'x' } },
    ],
    [
      'format_shape: formatting with no properties',
      'rebel_office_powerpoint_format_shape',
      { slideIndex: 1, target: { type: 'shapeId', shapeId: 's1' }, formatting: {} },
    ],
  ])('rejects %s before any sidecar relay', async (_label, name, args) => {
    const result = await callTool(name as string, args as Record<string, unknown>);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Input validation error');
    const parsed = JSON.parse(result.text);
    expect(parsed).toMatchObject({ ok: false, app: (name as string).split('_')[2],
      action: (name as string).split('_').slice(3).join('_'),
      error: { code: 'INVALID_ARGUMENT', retryable: false, fix: expect.any(String) } });
  });

  it.each([
    [
      'apply_style: searchText target with searchText',
      'rebel_office_word_apply_style',
      { style: 'Heading 1', target: { type: 'searchText', searchText: 'Quarterly' } },
    ],
    [
      'apply_style: selection target',
      'rebel_office_word_apply_style',
      { style: 'Quote', target: { type: 'selection' } },
    ],
    [
      'apply_style: paragraphRange with startParagraph',
      'rebel_office_word_apply_style',
      { style: 'Normal', target: { type: 'paragraphRange', startParagraph: 0 } },
    ],
    [
      'delete_shape: shapeId target with shapeId',
      'rebel_office_powerpoint_delete_shape',
      { slideIndex: 1, target: { type: 'shapeId', shapeId: 'shape-42' } },
    ],
    [
      'format_shape: valid target and formatting',
      'rebel_office_powerpoint_format_shape',
      {
        slideIndex: 1,
        target: { type: 'placeholder', placeholder: 'title' },
        formatting: { fillColor: '#4472C4' },
      },
    ],
  ])('accepts %s (fails later at the sidecar boundary, not validation)', async (_label, name, args) => {
    const result = await callTool(name as string, args as Record<string, unknown>);
    // No sidecar is configured here, so a schema-valid call must get PAST
    // validation and fail at the sidecar lifecycle instead.
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('Input validation error');
  });
});


it.each(['rebel_office_setup', 'rebel_office_status', 'unknown_tool'])(
  '%s returns the result shape on failure', async (name) => {
    const response = await client.callTool({ name, arguments: {} });
    expect(response.isError).toBe(true);
    if (name === 'rebel_office_status') expect((response.content as Array<{ text: string }>)[0]!.text).not.toContain('rebel_office_setup');
    expect(JSON.parse((response.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      ok: false, app: name === 'unknown_tool' ? 'office' : 'all', action: name === 'unknown_tool' ? 'unknown' : name.slice('rebel_office_'.length),
      error: { code: name === 'unknown_tool' ? 'INVALID_ARGUMENT' : name === 'rebel_office_status' ? 'SIDECAR_ERROR' : 'SIDECAR_NOT_RUNNING' },
    });
  },
);

describe('handler failures', () => {
  it.each([
    [new TypeError('Unexpected handler bug'), 'INTERNAL_ERROR'],
    ['Unexpected thrown string', 'INTERNAL_ERROR'],
    [new McpError(ErrorCode.InternalError, 'Internal handler error'), 'INTERNAL_ERROR'],
    [new McpError(ErrorCode.InvalidParams, 'Invalid handler argument'), 'INVALID_ARGUMENT'],
  ])('classifies %s as %s', async (error, code) => {
    const tool = hooks.registeredTools.get('rebel_office_word_read_document');
    const original = tool.handler;
    tool.handler = () => { throw error; };
    try {
      const response = await client.callTool({ name: 'rebel_office_word_read_document', arguments: {} });
      expect(response.isError).toBe(true);
      expect(JSON.parse((response.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        ok: false, app: 'word', action: 'read_document', error: { code },
      });
    } finally {
      tool.handler = original;
    }
  });

  it('classifies a disabled tool as INVALID_ARGUMENT', async () => {
    const tool = hooks.registeredTools.get('rebel_office_word_read_document');
    tool.disable();
    try {
      const response = await client.callTool({ name: 'rebel_office_word_read_document', arguments: {} });
      expect(JSON.parse((response.content as Array<{ text: string }>)[0]!.text).error.code).toBe('INVALID_ARGUMENT');
    } finally {
      tool.enable();
    }
  });

  it.each(['MCP_OFFICE_SIDECAR_DISABLE', 'REBEL_DISABLE_OFFICE_SIDECAR'])(
    'reports setup disabled by %s without suggesting Settings', async (envName) => {
      vi.stubEnv(envName, '1');
      try {
        const response = await client.callTool({ name: 'rebel_office_setup', arguments: {} });
        const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
        expect(response.isError).toBe(true);
        expect(result).toMatchObject({ ok: false, app: 'all', action: 'setup', error: {
          code: 'CONNECTION_DISABLED', retryable: false,
          message: expect.stringContaining('turned off for this Rebel installation'),
          fix: expect.stringContaining('manages this Rebel installation'),
        } });
        expect(result.error.fix).not.toContain('Settings');
        expect(JSON.stringify(result)).not.toContain(envName);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

it('derives all 60 app identities from their actual sidecar action', async () => {
  const tools = [...hooks.registeredTools].filter(([name]) => /^rebel_office_(word|excel|powerpoint)_/.test(name));
  expect(tools).toHaveLength(60);
  for (const [name, tool] of tools) {
    const dispatch = tool.handler.toString().match(/sidecarRequest\(['"](word|excel|powerpoint)['"],\s*['"]([^'"]+)['"]/);
    expect(dispatch, name).not.toBeNull();
    expect(name).toBe(`rebel_office_${dispatch![1]}_${dispatch![2]}`);
  }
});

it('says every Word paragraph position is 0-based, and target positions say how to recover a wrong number', () => {
  const fields = [...hooks.registeredTools].filter(([name]) => name.startsWith('rebel_office_word_')).flatMap(([name, tool]) =>
    Object.entries((tool.inputSchema as { properties?: Record<string, { description?: string; properties?: Record<string, { description?: string }> }> }).properties ?? {})
      .flatMap(([key, schema]) => [[key, schema] as const, ...Object.entries(schema.properties ?? {})])
      .filter(([key]) => /^(paragraphIndex|startParagraph|endParagraph)$/.test(key))
      .map(([key, schema]) => ({ field: `${name}.${key}`, description: schema.description ?? '' })));
  expect(fields.length).toBeGreaterThanOrEqual(8);
  for (const { field, description } of fields) {
    // apply_style's schema is pinned by super-mcp's fixture, so it keeps its shorter wording.
    expect(description, field).toContain(field.includes('apply_style') ? '0-based' : '0-based: the first paragraph is 0');
    if (!/read_document|endParagraph|apply_style/.test(field)) expect(description, field).toContain('make the edit and say which paragraph you used');
  }
});

it('says 0-based or 1-based on every number field that picks a place, in every app', () => {
  // Word counts paragraphs from 0 and PowerPoint counts slides from 1, so a position field that does not
  // say which lets the AI act one place off. A number that picks no place is listed here by its full path
  // (a count, a limit, rows to skip, a cell value), or is a size or offset listed with its unit in points;
  // any other number field, including a new one or one inside anyOf, must name its base.
  const notAPosition = new Set([
    'rebel_office_word_read_document.maxParagraphs', 'rebel_office_word_find_text.limit',
    'rebel_office_word_get_tracked_changes.limit', 'rebel_office_excel_read_range.limit',
    'rebel_office_excel_read_table.limit', 'rebel_office_excel_read_table.offset',
    'rebel_office_excel_set_formula.fillDown', 'rebel_office_excel_insert_rows_columns.count',
    'rebel_office_excel_delete_rows_columns.count', 'rebel_office_powerpoint_get_slides.limit',
    'rebel_office_excel_write_range.values[][]', 'rebel_office_excel_add_conditional_formatting.rule.values[]',
    'rebel_office_excel_filter_table.filters[].criteria.value', 'rebel_office_excel_add_data_validation.rule.minimum',
    'rebel_office_excel_add_data_validation.rule.maximum',
  ]);
  const box = (parent: string) => ['left', 'top', 'width', 'height'].map(side => `rebel_office_${parent}.${side}`);
  const inPoints = new Set([
    ...box('excel_create_chart.position'), ...box('powerpoint_add_image.position'),
    ...box('powerpoint_add_shape.position'), ...box('powerpoint_add_text_box.position'),
    ...box('powerpoint_format_shape.formatting'),
    'rebel_office_word_insert_image.width', 'rebel_office_word_insert_image.height',
    'rebel_office_excel_format_range.formatting.fontSize', 'rebel_office_powerpoint_add_text_box.formatting.fontSize',
    'rebel_office_powerpoint_update_text.formatting.fontSize', 'rebel_office_word_format_text.formatting.fontSize',
    'rebel_office_powerpoint_add_shape.lineWidth', 'rebel_office_powerpoint_format_shape.formatting.lineWidth',
  ]);
  const notInPoints: string[] = [];
  type Schema = { type?: string; description?: string; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[]; allOf?: Schema[] };
  const positions: { field: string; description: string }[] = [];
  const exempted = new Set<string>();
  const walk = (path: string, schema: Schema, inherited: string) => {
    const description = schema.description ?? inherited;
    if (schema.type === 'integer' || schema.type === 'number') {
      if (notAPosition.has(path)) exempted.add(path);
      else if (inPoints.has(path)) {
        exempted.add(path);
        if (!/\bin points\b/.test(description)) notInPoints.push(path);
      } else positions.push({ field: path, description });
    }
    for (const [child, value] of Object.entries(schema.properties ?? {})) walk(`${path}.${child}`, value, '');
    if (schema.items) walk(`${path}[]`, schema.items, '');
    for (const option of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) walk(path, option, description);
  };
  for (const [name, tool] of hooks.registeredTools) walk(name, tool.inputSchema as Schema, '');
  expect([...notAPosition, ...inPoints].filter(path => !exempted.has(path)), 'listed paths that no longer exist').toEqual([]);
  expect(notInPoints, 'listed sizes that no longer say "in points"').toEqual([]);
  expect(positions.length).toBeGreaterThanOrEqual(25);
  expect(positions.filter(({ description }) => !/\b[01]-based\b/.test(description)).map(({ field }) => field)).toEqual([]);
});

it('keeps the public tool names and input schemas unchanged', async () => {
  const { createHash } = await import('node:crypto');
  const surface = [...hooks.registeredTools].map(([name, tool]) => ({ name, inputSchema: tool.inputSchema }));
  expect(createHash('sha256').update(JSON.stringify(surface)).digest('hex')).toMatchInlineSnapshot(`"327177b1717fd07728fdceb907566f03be911918d0a525179b89ba847afa2183"`);
});

it('leaves permission decisions to the host and keeps undo-limited tools destructive', async () => {
  const { tools } = await client.listTools();
  const askFirst = /confirm (it |this )?with the user|user (explicit )?(confirmation|approval)|explicit user (confirmation|approval)|confirm[^.]{0,40}with user|ask the user (before|first)/i;
  // Kept on purpose (PowerPoint for Mac): it protects the person's newer edits, not a permission ask.
  const keptNewerEditCheck = 'ask the user before reversing if it has changed since the edit';
  for (const tool of tools) {
    const text = JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }).replaceAll(keptNewerEditCheck, '');
    expect.soft(text, tool.name).not.toMatch(askFirst);
  }
  for (const name of ['rebel_office_excel_delete_worksheet', 'rebel_office_powerpoint_delete_shape', 'rebel_office_powerpoint_delete_slide', 'rebel_office_powerpoint_apply_layout', 'rebel_office_powerpoint_update_text', 'rebel_office_powerpoint_set_speaker_notes']) {
    const tool = tools.find((tool) => tool.name === name);
    expect(tool, name).toBeDefined();
    expect(tool!.annotations?.destructiveHint, name).toBe(true);
  }
});
