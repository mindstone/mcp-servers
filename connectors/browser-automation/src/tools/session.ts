import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { execAgentBrowser } from '../browser-client.js';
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
      description: 'Close the browser session. Sessions are saved automatically.',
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
      return JSON.stringify({ ok: true, message: 'Browser session closed. Sessions are saved automatically.' });
    }),
  );

  server.registerTool(
    'browser_authenticate',
    {
      description: `Open a page in a visible browser window, so the person can sign in to a site there. The sign-in is kept in this browser's saved session, which is saved when the browser closes (browser_close).`,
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
      validateUrlScheme(args.url);
      await execAgentBrowser(['open', args.url], { headed: true });
      return JSON.stringify({
        ok: true,
        url: wrapUntrusted(args.url, 'browser-automation:url'),
        message: `Browser opened in visible mode. The user should log in manually. Their session will be saved automatically when the browser is closed.`,
        next_step: 'Once the person has signed in, read the page again with browser_snapshot. Call browser_close when the task is done, which saves the session.',
      });
    }),
  );
}
