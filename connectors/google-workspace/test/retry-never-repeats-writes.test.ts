import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';
import { cleanupToolServer, loadToolServer } from './fixtures/tool-call.js';

const CALENDAR_EVENTS = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const TOKEN = 'https://oauth2.googleapis.com/token';
const ATTACHMENT = { content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' };

/** Drive accepts every upload; Google answers every Calendar write with 401; renewal always works. */
function refuseCalendarWrites(): { uploads: number; writes: number } {
  const counts = { uploads: 0, writes: 0 };
  const refused = () => {
    counts.writes += 1;
    return HttpResponse.json({ error: { code: 401, message: 'Invalid Credentials' } }, { status: 401 });
  };
  mswServer.use(
    http.post(DRIVE_UPLOAD, () => {
      counts.uploads += 1;
      return HttpResponse.json({ id: `file-${counts.uploads}`, name: 'agenda.txt', mimeType: 'text/plain', webViewLink: 'https://drive.google.com/file/d/x/view' });
    }),
    http.post(TOKEN, () => HttpResponse.json({ access_token: 'renewed-access-token', expires_in: 3600, token_type: 'Bearer' })),
    http.get(`${CALENDAR_EVENTS}/evt-1`, () => HttpResponse.json({ id: 'evt-1', summary: 'Planning' })),
    http.patch(`${CALENDAR_EVENTS}/evt-1`, refused),
    http.post(CALENDAR_EVENTS, refused),
  );
  return counts;
}

afterEach(() => cleanupToolServer());

describe('a refused Calendar write after a Drive upload', () => {
  it('editing an event uploads its attachment once and says to check before trying again', async () => {
    const counts = refuseCalendarWrites();
    const call = await loadToolServer();

    const result = await call('manage_workspace_calendar_event', {
      eventId: 'evt-1', action: 'update_time', attachments: [ATTACHMENT],
    });

    expect(counts.uploads).toBe(1);
    expect(counts.writes).toBeGreaterThanOrEqual(1);
    expect(result.content[0].text).toMatch(/may already have partly run/);
  });

  it('creating an event uploads its attachment once', async () => {
    const counts = refuseCalendarWrites();
    const call = await loadToolServer();

    const result = await call('create_workspace_calendar_event', {
      summary: 'Planning',
      start: { dateTime: '2026-12-15T10:00:00Z' },
      end: { dateTime: '2026-12-15T11:00:00Z' },
      attachments: [ATTACHMENT],
    });

    expect(counts.uploads).toBe(1);
    expect(result.content[0].text).toMatch(/may already have partly run/);
  });
});

describe('a renewed sign-in that cannot be saved', () => {
  afterEach(() => vi.doUnmock('../src/utils/atomicCredentialWrite.js'));

  it('is reported with its remedy instead of letting the tool run on', async () => {
    // A full disk: every credential write fails.
    vi.doMock('../src/utils/atomicCredentialWrite.js', async importOriginal => ({
      ...await importOriginal<typeof import('../src/utils/atomicCredentialWrite.js')>(),
      atomicCredentialWrite: async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); },
    }));
    let refreshes = 0;
    let reads = 0;
    mswServer.use(
      http.post(TOKEN, () => {
        refreshes += 1;
        return HttpResponse.json({ access_token: 'renewed-access-token', expires_in: 3600, token_type: 'Bearer' });
      }),
      http.get('https://www.googleapis.com/calendar/v3/users/me/calendarList', () => {
        reads += 1;
        return HttpResponse.json({ items: [] });
      }),
    );
    const call = await loadToolServer();
    // The saved sign-in has expired, so the call must renew it first.
    const tokenPath = path.join(process.env.CREDENTIALS_PATH!, 'user-example-com.token.json');
    const token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    fs.writeFileSync(tokenPath, JSON.stringify({ ...token, expiry_date: Date.now() - 60_000 }));

    const result = await call('list_workspace_calendars', {});

    expect(result.content[0].text).toMatch(/credentials directory is writable/);
    expect(reads).toBe(0);
    expect(refreshes).toBe(1);
  });
});
