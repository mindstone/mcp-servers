import { describe, expect, it } from 'vitest';
import {
  allTools,
  DESTRUCTIVE_TOOL_NAME_PATTERN,
  FORCE_DESTRUCTIVE_TOOL_NAMES,
  LOCAL_ONLY_TOOL_NAMES,
} from '../src/tools/definitions.js';

const localOnlyToolSet = new Set<string>(LOCAL_ONLY_TOOL_NAMES);
const forceDestructiveToolSet = new Set<string>(FORCE_DESTRUCTIVE_TOOL_NAMES);

describe('HubSpot tool annotation sweep', () => {
  it('sets destructiveHint=true on mutator and auth-state tools', () => {
    const toolsRequiringDestructiveHint = allTools.filter(
      tool =>
        DESTRUCTIVE_TOOL_NAME_PATTERN.test(tool.name) ||
        forceDestructiveToolSet.has(tool.name)
    );

    expect(toolsRequiringDestructiveHint.length).toBeGreaterThan(0);

    for (const tool of toolsRequiringDestructiveHint) {
      expect(tool.annotations?.destructiveHint).toBe(
        true,
        `Expected destructiveHint=true for ${tool.name}`
      );
    }
  });

  it('sets openWorldHint=true for non-local tools and false for local diagnostics', () => {
    for (const tool of allTools) {
      const expectedOpenWorld = !localOnlyToolSet.has(tool.name);
      expect(tool.annotations?.openWorldHint).toBe(
        expectedOpenWorld,
        `Expected openWorldHint=${expectedOpenWorld} for ${tool.name}`
      );
    }
  });

  it('leaves permission decisions to the host and keeps affected tools destructive', () => {
    const askFirst = /confirm (it |this )?with the user|user (explicit )?(confirmation|approval)|explicit user (confirmation|approval)|confirm[^.]{0,40}with user|ask the user (before|first)/i;
    for (const tool of allTools) {
      expect.soft(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }), tool.name).not.toMatch(askFirst);
    }
    for (const name of ['delete_hubspot_note', 'delete_hubspot_workflow', 'upload_hubspot_file', 'import_hubspot_file_from_url']) {
      const tool = allTools.find((tool) => tool.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it('marks every tool that is not read-only as destructive', () => {
    for (const tool of allTools) {
      if (tool.annotations?.readOnlyHint === false) {
        expect(tool.annotations?.destructiveHint, tool.name).toBe(true);
      }
    }
  });

  it('workflow deletion takes only flowId without a confirm argument', () => {
    const tool = allTools.find((tool) => tool.name === 'delete_hubspot_workflow')!;
    expect(tool.inputSchema.properties).not.toHaveProperty('confirm');
    expect(tool.inputSchema.required).toEqual(['flowId']);
  });
});
