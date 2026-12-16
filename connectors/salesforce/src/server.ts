import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { SERVER_NAME, SERVER_VERSION } from './types.js';
import { resolveAuthMode } from './auth.js';
import { limitReplySize } from './utils.js';
import {
  registerAuthTools,
  registerAccountTools,
  registerContactTools,
  registerOpportunityTools,
  registerLeadTools,
  registerTaskTools,
  registerCaseTools,
  registerEventTools,
  registerSearchTools,
  registerNoteTools,
  registerCampaignTools,
  registerReportTools,
  registerUserTools,
  registerQueryTools,
} from './tools/index.js';

/** An McpServer whose replies are kept within one MCP message, on any transport. */
class ReplySizeLimitedServer extends McpServer {
  override connect(transport: Transport): Promise<void> {
    return super.connect(limitReplySize(transport));
  }
}

export function createServer(): McpServer {
  resolveAuthMode();

  const server = new ReplySizeLimitedServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerAuthTools(server);
  registerAccountTools(server);
  registerContactTools(server);
  registerOpportunityTools(server);
  registerLeadTools(server);
  registerTaskTools(server);
  registerCaseTools(server);
  registerEventTools(server);
  registerSearchTools(server);
  registerNoteTools(server);
  registerCampaignTools(server);
  registerReportTools(server);
  registerUserTools(server);
  registerQueryTools(server);

  return server;
}
