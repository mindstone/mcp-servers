import { Window } from 'happy-dom';
import { expect, it } from 'vitest';
import { buildComposeAppHtml } from '../src/index.js';

it('posts exactly current edit fields while Send and Save draft keep their actual tools', () => {
  const window = new Window();
  try {
    window.document.write(buildComposeAppHtml({
      resourceUri: 'ui://microsoft-mail/compose-email',
      sendToolName: 'send_email',
      includeAccount: false,
      draftToolName: 'create_draft',
      fromMissingHelperText:
        "Couldn't confirm which email account to send from. Cancel, then ask your assistant to recreate this draft.",
      fields: { cc: true, bcc: true },
      deepLink: { kind: 'none' },
    }));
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
    expect(saved.params).toMatchObject({ name: 'create_draft', arguments: edit });
    expect(saved.params).not.toHaveProperty('_meta');
    window.dispatchEvent(new window.MessageEvent('message', { data: { jsonrpc: '2.0', id: saved.id, error: { message: 'Refused', data: { reason: 'not-dispatched' } } } }));
    window.document.getElementById('sendButton')!.click();
    expect(posted.filter(message => message.method === 'tools/call').at(-1)?.params).toMatchObject({ name: 'send_email', arguments: edit, _meta: { 'mcp-app/cardOutcome': 'sent' } });
  } finally { window.close(); }
});
