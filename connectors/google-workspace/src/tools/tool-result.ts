import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpToolResponse } from './types.js';

interface InlineUiToolResult {
  text: string;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
}

function isInlineUiToolResult(result: unknown): result is InlineUiToolResult {
  if (typeof result !== 'object' || result === null) return false;
  const candidate = result as Record<string, unknown>;
  if (typeof candidate.text !== 'string') return false;
  if (typeof candidate._meta !== 'object' || candidate._meta === null) return false;
  const ui = (candidate._meta as Record<string, unknown>).ui;
  if (typeof ui !== 'object' || ui === null) return false;
  return typeof (ui as Record<string, unknown>).resourceUri === 'string';
}

function isMcpToolResponseResult(result: unknown): result is McpToolResponse {
  if (typeof result !== 'object' || result === null) return false;
  const candidate = result as Record<string, unknown>;
  if (!Array.isArray(candidate.content)) return false;
  const contentValid = candidate.content.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const block = entry as Record<string, unknown>;
    return block.type === 'text' && typeof block.text === 'string';
  });
  if (!contentValid) return false;
  if (candidate.isError !== undefined && typeof candidate.isError !== 'boolean') return false;
  return true;
}

function extractResultMeta(result: unknown): Record<string, unknown> {
  if (typeof result !== 'object' || result === null) {
    return {};
  }
  const maybeMeta = (result as { _meta?: unknown })._meta;
  return (typeof maybeMeta === 'object' && maybeMeta !== null)
    ? (maybeMeta as Record<string, unknown>)
    : {};
}

export function formatToolResult(result: unknown): CallToolResult {
  // Wrap result in McpToolResponse format
  // Handle different result types appropriately:
  // - undefined: return success message
  // - string: return as-is (pre-formatted text from handlers)
  // - object: JSON stringify (compact to save tokens)
  if (isInlineUiToolResult(result)) {
    return {
      content: [{
        type: 'text',
        text: result.text
      }],
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent as Record<string, unknown> }
        : {}),
      _meta: result._meta ?? {}
    };
  }

  if (isMcpToolResponseResult(result)) {
    return result as CallToolResult;
  }

  let responseText: string;
  if (result === undefined) {
    responseText = JSON.stringify({ status: 'success', message: 'Operation completed successfully' });
  } else if (typeof result === 'string') {
    // String results are pre-formatted - don't double-stringify
    responseText = result;
  } else {
    // Objects get compact JSON (no pretty-print to save tokens)
    responseText = JSON.stringify(result);
  }

  return {
    content: [{
      type: 'text',
      text: responseText
    }],
    _meta: extractResultMeta(result)
  };
}
