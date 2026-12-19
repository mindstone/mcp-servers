// The historical golden remains unchanged. HTML now includes the shared send
// builder and assistant attribution, so compare the actual click against the old
// card and keep a separate byte-parity check of freshly generated HTML against
// the committed runtime template.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { COMPOSE_EMAIL_HTML } from '../src/resources/compose-email-template.js';
import { buildFileContents } from '../scripts/gen-compose-html.mjs';

const GOLDEN_PATH = fileURLToPath(new URL('./fixtures/compose-email-golden.html', import.meta.url));

describe('compose-email byte parity', () => {
  it('preserves legacy click payloads against the unchanged pre-extraction golden', () => {
    const golden = readFileSync(GOLDEN_PATH, 'utf8');
    // Attribution and the shared builder intentionally change the HTML bytes.
    // Retain the historical fixture to compare actual old and new clicks.
    function clickPayload(html: string) {
      const window = new Window();
      try {
        window.document.write(html);
        let payload: unknown;
        window.parent.postMessage = (message: { method?: string; params?: unknown }) => {
          if (message.method === 'tools/call') payload = message.params;
        };
        window.eval(window.document.querySelector('script')!.textContent!);
        window.dispatchEvent(new window.MessageEvent('message', { data: {
          method: 'ui/notifications/tool-result', params: { structuredContent: {
            to: [' ada@example.com ', 'grace@example.com'], cc: [' cc@example.com '], bcc: [],
            subject: '  Update  ', body: '  indented report\n', email: 'sender@example.com',
          } },
        } }));
        window.document.getElementById('sendButton')!.click();
        expect(payload).toBeDefined();
        return payload;
      } finally { window.close(); }
    }
    expect(clickPayload(COMPOSE_EMAIL_HTML)).toEqual(clickPayload(golden));
  });

  it('freshly generated Gmail HTML reproduces the committed runtime template', () => {
    const { templateTs, previewHtml } = buildFileContents();
    const runtimeTemplate = readFileSync(new URL('../src/resources/compose-email-template.ts', import.meta.url));
    expect(Buffer.from(templateTs, 'utf8')).toEqual(runtimeTemplate);
    const runtimeHtml = '\n' + previewHtml;
    expect(runtimeHtml.length).toBe(COMPOSE_EMAIL_HTML.length);
    expect(runtimeHtml).toBe(COMPOSE_EMAIL_HTML);
  });
});


it('posts exactly current edit fields while Send and Save draft keep their actual tools', () => {
  const window = new Window();
  try {
    window.document.write(COMPOSE_EMAIL_HTML);
    const posted: Array<{ method?: string; params?: unknown }> = [];
    window.parent.postMessage = (message: { method?: string; params?: unknown }) => { posted.push(message); };
    window.eval(window.document.querySelector('script')!.textContent!);
    window.dispatchEvent(new window.MessageEvent('message', { data: { method: 'ui/notifications/tool-result', params: { structuredContent: {
      to: ['ada@example.com'], cc: [], bcc: [], subject: 'Original', body: 'Original', email: 'sender@example.com',
    } } } }));
    for (const [id, value] of Object.entries({ toInput: ' ada@example.com, grace@example.com ', ccInput: ' cc@example.com ',
      bccInput: 'bcc@example.com', subjectInput: ' Edited ', bodyInput: ' Current body\n' })) {
      const element = window.document.getElementById(id) as unknown as { value: string; dispatchEvent(event: unknown): void };
      element.value = value;
      element.dispatchEvent(new window.Event('input'));
    }
    const edit = { to: ['ada@example.com', 'grace@example.com'], cc: ['cc@example.com'], bcc: ['bcc@example.com'], subject: ' Edited ', body: ' Current body\n' };
    expect(posted.filter(message => message.method === 'mcp-app:compose-edit').at(-1)).toEqual({ method: 'mcp-app:compose-edit', params: edit });
    window.document.getElementById('draftButton')!.click();
    const saved = posted.filter(message => message.method === 'tools/call').at(-1) as { id?: unknown; params: unknown };
    expect(saved.params).toMatchObject({ name: 'create_workspace_draft', arguments: edit });
    expect(saved.params).not.toHaveProperty('_meta');
    window.dispatchEvent(new window.MessageEvent('message', { data: { jsonrpc: '2.0', id: saved.id, error: { message: 'Refused', data: { reason: 'not-dispatched' } } } }));
    window.document.getElementById('sendButton')!.click();
    expect(posted.filter(message => message.method === 'tools/call').at(-1)?.params).toMatchObject({ name: 'send_workspace_email', arguments: edit, _meta: { 'mcp-app/cardOutcome': 'sent' } });
  } finally { window.close(); }
});

it('marks an edited card Sent when the host delivers a typed send as shown', () => {
  const window = new Window();
  try {
    window.document.write(COMPOSE_EMAIL_HTML);
    const calls: unknown[] = [];
    window.parent.postMessage = (message: { method?: string }) => { if (message.method === 'tools/call') calls.push(message); };
    window.eval(window.document.querySelector('script')!.textContent!);
    window.dispatchEvent(new window.MessageEvent('message', { data: { method: 'ui/notifications/tool-result', params: { structuredContent: {
      to: ['ada@example.com'], cc: [], bcc: [], subject: 'Original', body: 'Original', email: 'sender@example.com',
    } } } }));
    for (const [id, value] of Object.entries({ toInput: 'grace@example.com', ccInput: 'cc@example.com', bccInput: 'bcc@example.com',
      subjectInput: 'Edited', bodyInput: 'Edited body' })) {
      const input = window.document.getElementById(id) as unknown as { value: string; dispatchEvent(event: unknown): void };
      input.value = value;
      input.dispatchEvent(new window.Event('input'));
    }
    // McpAppView removes agent attribution only for the host-proved send-as-shown outcome.
    window.dispatchEvent(new window.MessageEvent('message', { source: window.eval('window.parent'), data: { method: 'mcp-app:card-outcome', params: { outcome: 'sent', at: 42 } } }));
    expect(window.document.getElementById('collapsedState')!.classList.contains('hidden')).toBe(false);
    expect(window.document.getElementById('collapsedMessage')!.textContent).toMatch(/sent/i);
    for (const id of ['collapsedMessage', 'successBox', 'unknownBox']) {
      expect(window.document.getElementById(id)!.textContent).not.toContain('original version');
    }
    window.document.getElementById('sendButton')!.click();
    expect(calls).toEqual([]);
  } finally { window.close(); }
});
