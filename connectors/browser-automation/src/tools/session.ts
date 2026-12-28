import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ConnectorError } from '../types.js';
import { authenticate, execAgentBrowser } from '../browser-client.js';
import { validateUrlScheme, withErrorHandling } from '../utils.js';
import { wrapUntrusted } from '../untrusted-content.js';

// URL scheme deny-list applied to browser_authenticate (validated by
// `validateUrlScheme` in utils.ts): only http: and https: URLs are
// permitted; about:blank is special-cased. Refused: file:, chrome:,
// chrome-extension:, javascript:, data:, view-source:, and about: URLs
// other than about:blank.

export function registerSessionTools(server: McpServer): void {
  server.registerTool(
    'browser_tabs',
    {
      description: 'List open tabs, open a new tab, close the current tab, or switch to a tab by number.',
      inputSchema: {
        action: z.enum(['list', 'new', 'close']).optional().describe('Tab action. Omit to list tabs.'),
        tab_number: z.number().int().positive().optional().describe('Tab to switch to: the number in its id in the tab list, e.g. 2 for [t2]. When given, action is ignored.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      if (args.tab_number !== undefined) {
        // The tab list names tabs t1, t2, ..., and the CLI takes only those ids.
        await execAgentBrowser(['tab', `t${args.tab_number}`]);
        return JSON.stringify({ ok: true, message: `Switched to tab ${args.tab_number}` });
      }
      const cliAction = args.action ?? 'list';
      const result = await execAgentBrowser(['tab', cliAction]);
      return JSON.stringify({ ok: true, tabs: wrapUntrusted(result.stdout.trim(), 'browser-automation:tabs') });
    }),
  );

  server.registerTool(
    'browser_close',
    {
      description: 'Close the browser session and save sign-in state from a running browser.',
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withErrorHandling(async () => {
      await execAgentBrowser(['close']);
      return JSON.stringify({ ok: true, message: 'Browser session closed.' });
    }, true),
  );

  server.registerTool(
    'browser_authenticate',
    {
      description: 'Open a window for the person to sign in. If the browser is hidden, list its open tabs and explain how to make them safe before closing. Call browser_close after the person confirms they are signed in to save the session.',
      inputSchema: {
        url: z.string().describe('Website URL to open for login (http://, https://, or about:blank)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      try {
        validateUrlScheme(args.url);
      } catch {
        throw new ConnectorError('Use a full http:// or https:// address.', 'URL_SCHEME_REJECTED', 'Include the scheme.');
      }
      await authenticate(args.url);
      return JSON.stringify({
        ok: true,
        message: 'When you’re signed in, leave the browser window open and say so here. Your sign-in is then saved and the window closes.',
        next_step: 'Wait for the person to tell you they are signed in, make any other browser work safe, then call browser_close before continuing.',
      });
    }, true),
  );
}
