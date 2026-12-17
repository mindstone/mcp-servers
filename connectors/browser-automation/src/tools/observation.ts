import { fileWriteContext } from '../file-write-context.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { execAgentBrowser, execAgentBrowserBatch } from '../browser-client.js';
import { withErrorHandling, withErrorHandlingRaw } from '../utils.js';
import { SNAPSHOT_TIMEOUT_MS, SCREENSHOT_TIMEOUT_MS } from '../types.js';
import { wrapUntrusted } from '../untrusted-content.js';
import { createPdfStagingTarget, discardStagingDir, installStagedFile } from '../path-safety.js';

/** Field types are absent from the accessibility tree, even for password inputs. Never read values. */
async function snapshotFields(snapshot: string): Promise<string> {
  const fields = [...snapshot.matchAll(/^\s*- (textbox|searchbox|combobox|spinbutton)(?: "(.*)")? \[ref=(e\d+)\]/gm)]
    .map((match) => ({ ref: `@${match[3]}`, label: match[2] ?? '', role: match[1] }));
  if (fields.length === 0) return '[]';
  const commands = fields.flatMap(({ ref }) => [['get', 'attr', ref, 'type'], ['get', 'attr', ref, 'autocomplete']]);
  const result = await execAgentBrowserBatch(commands, { timeoutMs: SNAPSHOT_TIMEOUT_MS });
  const attrs = z.array(z.object({ success: z.boolean(), result: z.object({ value: z.string().nullable() }).nullish() }))
    .length(commands.length).parse(JSON.parse(result.stdout));
  const value = (i: number) => (attrs[i].success && attrs[i].result ? { value: attrs[i].result.value } : null);
  // A field that re-rendered away between the read and this lookup is left out: the app then treats
  // its ref as unread and masks what is typed into it, and the rest of the read still comes back.
  return JSON.stringify(fields.flatMap((field, i) => {
    const kind = value(i * 2);
    const autocomplete = value(i * 2 + 1);
    return kind && autocomplete ? [{ ...field, kind: kind.value ?? field.role, autocomplete: autocomplete.value ?? '' }] : [];
  }));
}

export function registerObservationTools(server: McpServer): void {
  server.registerTool(
    'browser_snapshot',
    {
      description: `Read the page as its interactive elements, each with a ref like @e1 that browser_click, browser_fill and the other interaction tools take.

Read before clicking or filling, and again after the page changes, since refs from an older read may point at the wrong element. By default only interactive elements are listed.`,
      inputSchema: {
        full: z.boolean().optional().default(false).describe('If true, show all elements (not just interactive). Default: false.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const cliArgs = args.full ? ['snapshot'] : ['snapshot', '-i'];
      const result = await execAgentBrowser(cliArgs, { timeoutMs: SNAPSHOT_TIMEOUT_MS });
      return JSON.stringify({ ok: true, fields: wrapUntrusted(await snapshotFields(result.stdout), 'browser-automation:fields'), snapshot: wrapUntrusted(result.stdout, 'browser-automation:snapshot') });
    }),
  );

  server.registerTool(
    'browser_screenshot',
    {
      description: 'Take a screenshot of the current page. Returns an image.',
      inputSchema: {
        full_page: z.boolean().optional().default(false).describe('Capture full scrollable page'),
        annotate: z.boolean().optional().default(false).describe('Add numbered element labels to the screenshot'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandlingRaw(async (args) => {
      const cliArgs = ['screenshot'];
      if (args.full_page) cliArgs.push('--full');
      if (args.annotate) cliArgs.push('--annotate');
      cliArgs.push('-'); // output to stdout

      const result = await execAgentBrowser(cliArgs, { timeoutMs: SCREENSHOT_TIMEOUT_MS });
      const data = result.stdout.trim();

      // agent-browser outputs base64 PNG when piped to stdout
      if (data.length > 100) {
        return {
          content: [{
            type: 'image' as const,
            data,
            mimeType: 'image/png',
          }],
        };
      }
      return {
        // Short stdout is not an image — it is CLI/page-derived text and must
        // be enveloped like every other external string.
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, message: 'Screenshot taken', note: wrapUntrusted(data, 'browser-automation:screenshot') }) }],
      };
    }),
  );

  server.registerTool(
    'browser_get_page_info',
    {
      description: 'Get the current page URL and title.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async () => {
      const urlResult = await execAgentBrowser(['get', 'url']);
      const titleResult = await execAgentBrowser(['get', 'title']);
      return JSON.stringify({
        ok: true,
        url: wrapUntrusted(urlResult.stdout.trim(), 'browser-automation:page-url'),
        title: wrapUntrusted(titleResult.stdout.trim(), 'browser-automation:page-title'),
      });
    }),
  );

  server.registerTool(
    'browser_get_text',
    {
      description: `Get the text content of the page (or of a single element).

Use this for reading and summarising page content — it returns clean text, unlike browser_snapshot which returns the interactive-element accessibility tree.`,
      inputSchema: {
        ref: z.string().optional().describe('Element ref from snapshot (e.g., "@e2") or CSS selector. Omit to get the whole page body text.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args) => {
      const selector = args.ref ?? 'body';
      const result = await execAgentBrowser(['get', 'text', selector], { pageText: true });
      return JSON.stringify({ ok: true, text: wrapUntrusted(result.stdout.trim(), 'browser-automation:page-text') });
    }),
  );

  server.registerTool(
    'browser_pdf',
    {
      _meta: { 'files/writeOutputs': { version: 1, outputs: [{ selector: ['file_path'], target: 'file', expandTilde: true }] } },
      description: `Save the current page as a PDF file.

When connected to a host that authorizes file writes, its path permission decision applies to file_path. For standalone clients, the file is written inside the workspace directory (MCP_WORKSPACE_PATH, or the system temp directory when unset) — file_path must resolve inside that workspace. Existing files are refused unless overwrite is set to true.`,
      inputSchema: {
        file_path: z.string().min(1).describe('Target file path for the PDF. Relative paths resolve inside the workspace directory; standalone absolute paths must be inside it; when connected to a host that authorizes file writes, its path permission decision applies (e.g., "reports/page.pdf").'),
        overwrite: z.boolean().optional().default(false).describe('Replace an existing file at file_path. Default: false — existing files are refused. A directory at file_path is refused even with overwrite: true.'),
      },
      annotations: {
        readOnlyHint: false,
        // Writes (and, with overwrite: true, replaces) a local file.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    withErrorHandling(async (args, extra) => {
      const writes = fileWriteContext(server.server.getClientCapabilities(), extra);
      // The CLI writes into a private staging dir. Install then re-verifies
      // the destination directory's canonical identity (pinned before the
      // CLI ran), so a post-validation swap of an intermediate directory is
      // refused rather than followed. A new file is written with
      // exclusive-create, so a planted leaf is refused; an overwrite goes to
      // a temp file renamed over the leaf, so the existing file survives a
      // failed write.
      const target = createPdfStagingTarget(args.file_path, args.overwrite, writes);
      try {
        await execAgentBrowser(['pdf', target.stagingPath]);
        installStagedFile(target, args.overwrite);
        return JSON.stringify({ ok: true, file_path: wrapUntrusted(target.destPath, 'browser-automation:path') });
      } finally {
        discardStagingDir(target.stagingDir);
      }
    }),
  );
}
