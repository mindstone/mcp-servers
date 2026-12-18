import { FILE_READ_CAPABILITIES, fileReadContext } from '../file-read-context.js';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createStdioTransport } from './stdio-transport.js';
import logger, { renderLogArg } from '../utils/logger.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  ErrorCode,
  McpError,
  Tool
} from '@modelcontextprotocol/sdk/types.js';
import { allTools } from './definitions.js';
import { ToolRegistry } from '../modules/tools/registry.js';
import { getAccountManager } from '../modules/accounts/index.js';
import { notConfiguredError } from '../modules/accounts/authMode.js';
import { initializeAllServices } from '../utils/service-initializer.js';
import { COMPOSE_EMAIL_HTML } from '../resources/compose-email-template.js';
import { normalizeArgs } from './param-normalizer.js';
import { createRegistrations } from './register/registration.js';
import { formatErrorResponse, withErrorHandling } from './error-envelope.js';
import { InvalidArgumentsError } from './input-schemas.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };
export const SERVER_VERSION = pkg.version;
export const SERVER_INFO = { name: 'Google Workspace MCP Server', version: SERVER_VERSION };

export function createServer(): McpServer {
  const mcp = new McpServer(SERVER_INFO, { capabilities: FILE_READ_CAPABILITIES });
  const toolRegistry = new ToolRegistry(allTools);
  const registrations = createRegistrations(mcp);
  mcp.server.registerCapabilities({ resources: {} });

  // Use the published definitions for discovery, preserving legacy schemas and ordering.
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Get tools with categories organized
    const categories = toolRegistry.getCategories();
    const toolsByCategory: { [key: string]: Tool[] } = {};

    for (const category of categories) {
      // Convert ToolMetadata to Tool (strip out category and aliases for SDK compatibility)
      toolsByCategory[category.name] = category.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        _meta: tool._meta,
        annotations: tool.annotations
      }));
    }

    return {
      tools: allTools.map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        _meta: tool._meta,
        annotations: tool.annotations
      })),
      _meta: {
        categories: toolsByCategory,
        aliases: Object.fromEntries(
          allTools.flatMap(tool =>
            (tool.aliases || []).map(alias => [alias, tool.name])
          )
        )
      }
    };
  });

  mcp.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri === 'ui://google-workspace/compose-email') {
      return {
        contents: [{
          uri: request.params.uri,
          mimeType: 'text/html',
          text: COMPOSE_EMAIL_HTML
        }]
      };
    }

    throw new McpError(
      ErrorCode.InvalidRequest,
      `Unknown resource: ${request.params.uri}`
    );
  });

  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) =>
    withErrorHandling(async () => {
      const reads = fileReadContext(mcp.server.getClientCapabilities(), { _meta: request.params._meta });
      const rawArgs = request.params.arguments;
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? normalizeArgs(rawArgs as Record<string, unknown>)
        : {};
      const toolName = request.params.name;

      // Look up the tool using the registry
      const tool = toolRegistry.getTool(toolName);
      if (!tool) {
        // Generate helpful error message with suggestions
        const errorMessage = toolRegistry.formatErrorWithSuggestions(toolName);
        throw new InvalidArgumentsError(errorMessage);
      }

      if ('expected_thread_id' in args && tool.name !== 'send_workspace_email') {
        throw new McpError(ErrorCode.InvalidParams, '"expected_thread_id" is only supported by send_workspace_email.');
      }

      // Unconfigured: only the account list runs (it reports the mode); the rest return setup steps.
      if (tool.name !== 'list_workspace_accounts' && getAccountManager().authMode === 'unconfigured') {
        throw notConfiguredError();
      }

      const entry = registrations.get(tool.name);
      if (!entry) throw new InvalidArgumentsError(`Unknown tool: ${request.params.name}`);
      return entry.callback(args, reads);
    })
  );
  return mcp;
}

export class GSuiteServer {
  private readonly mcp = createServer();

  private get server() {
    return this.mcp.server;
  }

  private formatErrorResponse(error: unknown) {
    return formatErrorResponse(error);
  }

  async run(): Promise<void> {
    try {
      // Initialize server
      logger.info(`google-workspace-mcp v${SERVER_VERSION}`);

      // Initialize all services
      await initializeAllServices();

      // Set up error handler
      this.server.onerror = (error) => console.error('MCP Error:', renderLogArg(error));

      // Connect transport
      const transport = createStdioTransport();
      await this.server.connect(transport);
      logger.info('Google Workspace MCP server running on stdio');
    } catch (error) {
      logger.error('Fatal server error:', error);
      throw error;
    }
  }
}
