import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { cleanupToolServer, loadToolServer, TOOL_CALL_EMAIL } from './fixtures/tool-call.js';

// One server instance answers tools for one account, but its services take the account by
// address, and an instance's account can change while it runs (one removed, the next one first).
// Each account's calls must go out with that account's own sign-in, whatever ran before them.
const OTHER = { email: 'other@example.com', accessToken: 'other-access-token' };
const OWN = 'Bearer test-access-token';
const OTHERS = `Bearer ${OTHER.accessToken}`;

function recordAuth(sentWith: string[]) {
  return ({ request }: { request: Request }) => {
    sentWith.push(`${new URL(request.url).hostname} ${request.headers.get('authorization') ?? ''}`);
  };
}

afterEach(() => cleanupToolServer());

describe('two accounts in one server', () => {
  it('a Drive client made for one account keeps that account sign-in after another account calls Calendar', async () => {
    const sentWith: string[] = [];
    const record = recordAuth(sentWith);
    mswServer.use(
      http.get('https://www.googleapis.com/drive/v3/files', ({ request }) => {
        record({ request });
        return HttpResponse.json({ files: [] });
      }),
      http.get('https://www.googleapis.com/calendar/v3/calendars/primary/events/evt-other', ({ request }) => {
        record({ request });
        return HttpResponse.json({ id: 'evt-other', summary: 'Dentist', start: { dateTime: '2026-12-20T10:00:00Z' }, end: { dateTime: '2026-12-20T11:00:00Z' } });
      }),
    );
    await loadToolServer({ otherAccounts: [OTHER] });
    const { getDriveService } = await import('../src/modules/drive/index.js');
    const { getCalendarService } = await import('../src/modules/calendar/index.js');
    const drive = await getDriveService();

    await drive.listFiles(TOOL_CALL_EMAIL);
    await getCalendarService().getEvent(OTHER.email, 'evt-other');
    await drive.listFiles(TOOL_CALL_EMAIL);

    expect(sentWith).toEqual([`www.googleapis.com ${OWN}`, `www.googleapis.com ${OTHERS}`, `www.googleapis.com ${OWN}`]);
  });

  it('each Gmail and Calendar call goes out with its own account sign-in, in any order', async () => {
    const sentWith: string[] = [];
    const record = recordAuth(sentWith);
    mswServer.use(
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/messages/:id', ({ request, params }) => {
        record({ request });
        return HttpResponse.json({ id: params.id, threadId: 't', labelIds: [], payload: { headers: [] } });
      }),
      http.get('https://www.googleapis.com/calendar/v3/calendars/primary/events/:id', ({ request, params }) => {
        record({ request });
        return HttpResponse.json({ id: params.id, summary: 'Planning', start: { dateTime: '2026-12-20T10:00:00Z' }, end: { dateTime: '2026-12-20T11:00:00Z' } });
      }),
    );
    await loadToolServer({ otherAccounts: [OTHER] });
    const { getGmailService } = await import('../src/modules/gmail/index.js');
    const { getCalendarService } = await import('../src/modules/calendar/index.js');

    for (const email of [TOOL_CALL_EMAIL, OTHER.email, TOOL_CALL_EMAIL]) {
      await getGmailService().getMessage(email, 'm1');
      await getCalendarService().getEvent(email, 'evt-1');
    }

    const own = [`gmail.googleapis.com ${OWN}`, `www.googleapis.com ${OWN}`];
    expect(sentWith).toEqual([...own, `gmail.googleapis.com ${OTHERS}`, `www.googleapis.com ${OTHERS}`, ...own]);
  });
  it('a Gmail call keeps its own account sign-in while another account call runs beside it', async () => {
    const sentWith: string[] = [];
    const auth = (request: Request) => request.headers.get('authorization') ?? '';
    let releaseList!: () => void;
    const listHeld = new Promise<void>(resolve => { releaseList = resolve; });
    mswServer.use(
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/drafts', async ({ request }) => {
        sentWith.push(`list ${auth(request)}`);
        await listHeld;
        return HttpResponse.json({ drafts: [{ id: 'd1' }] });
      }),
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/drafts/:id', ({ request, params }) => {
        sentWith.push(`draft ${auth(request)}`);
        return HttpResponse.json({ id: params.id, message: { id: 'm1', threadId: 't1', labelIds: [] } });
      }),
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/messages/:id', ({ request, params }) => {
        sentWith.push(`message ${auth(request)}`);
        return HttpResponse.json({ id: params.id, threadId: 't', labelIds: [], payload: { headers: [] } });
      }),
    );
    await loadToolServer({ otherAccounts: [OTHER] });
    const { getGmailService } = await import('../src/modules/gmail/index.js');
    const gmail = getGmailService();

    // The work account's draft list is still waiting on Google when the other account's call runs.
    const drafts = gmail.manageDraft({ email: TOOL_CALL_EMAIL, action: 'read' });
    await vi.waitFor(() => expect(sentWith).toContain(`list ${OWN}`));
    await gmail.getMessage(OTHER.email, 'm1');
    releaseList();
    await drafts;

    expect(sentWith).toEqual([`list ${OWN}`, `message ${OTHERS}`, `draft ${OWN}`]);
  });

  it('a renewed sign-in reaches the clients already made for that account, with one renewal', async () => {
    const sentWith: string[] = [];
    let renewals = 0;
    mswServer.use(
      http.get('https://www.googleapis.com/drive/v3/files', ({ request }) => {
        sentWith.push(request.headers.get('authorization') ?? '');
        return HttpResponse.json({ files: [] });
      }),
      http.post('https://oauth2.googleapis.com/token', () => {
        renewals += 1;
        return HttpResponse.json({ access_token: 'renewed-access-token', expires_in: 3600, token_type: 'Bearer' });
      }),
    );
    const call = await loadToolServer();
    expect((await call('list_drive_files', {})).isError).toBeFalsy();

    // The saved sign-in is now about to expire, so the next call renews it first.
    const tokenFile = path.join(process.env.CREDENTIALS_PATH!, 'user-example-com.token.json');
    const saved = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(tokenFile, JSON.stringify({ ...saved, expiry_date: Date.now() + 60_000 }));
    expect((await call('list_drive_files', {})).isError).toBeFalsy();
    expect((await call('list_drive_files', {})).isError).toBeFalsy();

    expect(renewals).toBe(1);
    expect(sentWith).toEqual([OWN, 'Bearer renewed-access-token', 'Bearer renewed-access-token']);
  });
});
