#!/usr/bin/env node
/**
 * Browser Automation MCP Server
 *
 * Provides headless browser automation via the agent-browser CLI.
 * Uses accessibility snapshots (@ref pointers) instead of fragile CSS selectors.
 * Sessions persist automatically between invocations. When the host stops this
 * server, it closes the browser (see src/stop.ts).
 *
 * Requirements:
 * - None beyond this package: it runs the native binary of its agent-browser dependency
 *
 * Environment variables:
 * - AGENT_BROWSER_SESSION_NAME: Session name for persistence (default: "mcp")
 * - AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: Periodic session autosave interval in ms (default: "0", off;
 *   the session is still saved on close). Read when the agent-browser daemon starts.
 * - AGENT_BROWSER_IDLE_TIMEOUT_MS: Daemon idle timeout in ms (default: 0, off). Read when the agent-browser daemon starts.
 * - MCP_DISABLE_GRACEFUL_FS=1: Disable the graceful-fs EMFILE mitigation patch
 */

// MUST be the very first import — installs the graceful-fs EMFILE mitigation
// before any other module touches node:fs.
import './installGracefulFs.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';
import { closeBrowserWhenHostStops } from './stop.js';
import { useEncryptedSignIns } from './saved-sign-ins.js';

async function main() {
  void useEncryptedSignIns();
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  closeBrowserWhenHostStops();
  console.error('Browser Automation MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
