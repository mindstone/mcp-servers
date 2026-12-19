import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';

const EMAIL = 'user@example.com';
const CALENDARS_ROOT = 'https://www.googleapis.com/calendar/v3/calendars';
const SHARED_CALENDAR = 'team@group.calendar.google.com';

type ToolResponse = {
  isError?: boolean;
  content: Array<{ text: string }>;
};

type RecordedRequest = { method: string; calendarId: string; eventId: string; sendUpdates?: string | null; supportsAttachments?: string | null; ifMatch?: string | null; body?: Record<string, unknown> };

let directory: string | undefined;

async function startServer() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-edit-calendar-id-'));
  const credentials = path.join(directory, 'credentials');
  fs.mkdirSync(credentials);
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({
    accounts: [{ email: EMAIL, category: 'work' }],
  }));
  fs.writeFileSync(path.join(credentials, 'user-example-com.token.json'), JSON.stringify({
    access_token: 'test-access-token',
    refresh_token: 'test-refresh-token',
    expiry_date: Date.now() + 3_600_000,
    scope: 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/drive',
  }));

  vi.stubEnv('ACCOUNTS_PATH', path.join(directory, 'accounts.json'));
  vi.stubEnv('CREDENTIALS_PATH', credentials);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-secret');
  vi.stubEnv('MCP_WORKSPACE_PATH', directory);
  vi.resetModules();

  const { initializeAllServices } = await import('../src/utils/service-initializer.js');
  await initializeAllServices();
  const { GSuiteServer } = await import('../src/tools/server.js');
  const server = new GSuiteServer() as unknown as {
    server: {
      _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<ToolResponse>>;
    };
  };
  return server.server._requestHandlers;
}

async function loadServer() {
  const handler = (await startServer()).get('tools/call');
  if (!handler) throw new Error('Tool call handler is not registered');

  return async (name: string, args: Record<string, unknown>): Promise<ToolResponse> => handler({
    method: 'tools/call',
    params: { name, arguments: { email: EMAIL, ...args } },
  }, {});
}

const RECURRING_EVENTS: Record<string, Record<string, unknown>> = {
  'instance-event': { id: 'instance-event', recurringEventId: 'master-event', start: { dateTime: '2026-01-05T10:00:00Z' }, originalStartTime: { dateTime: '2026-01-05T10:00:00Z' } },
  'master-event': { id: 'master-event', recurrence: ['RRULE:FREQ=DAILY'], start: { dateTime: '2026-01-01T10:00:00Z' } },
  // All-day daily series; its 21 Nov occurrence was moved to 10 Nov.
  'moved-instance': { id: 'moved-instance', recurringEventId: 'allday-master', start: { date: '2026-11-10' }, originalStartTime: { date: '2026-11-21' } },
  'allday-instance': { id: 'allday-instance', recurringEventId: 'allday-master', start: { date: '2026-11-02' }, originalStartTime: { date: '2026-11-02' } },
  'allday-master': { id: 'allday-master', recurrence: ['RRULE:FREQ=DAILY'], start: { date: '2026-11-01' } },
  // Timed series with a COUNT; its 21 Nov 15:00 UTC occurrence, written with a different offset.
  'timed-instance': { id: 'timed-instance', recurringEventId: 'timed-master', start: { dateTime: '2026-11-21T15:00:00Z' }, originalStartTime: { dateTime: '2026-11-21T16:00:00+01:00' } },
  // Round-3 probe: a series start without an offset (Google allows it with timeZone), and its second occurrence.
  'offsetless-instance': { id: 'offsetless-instance', recurringEventId: 'offsetless-master', start: { dateTime: '2026-01-02T09:00:00+14:00', timeZone: 'Pacific/Kiritimati' }, originalStartTime: { dateTime: '2026-01-02T09:00:00+14:00', timeZone: 'Pacific/Kiritimati' } },
  // Round-4 probe: a folded rule line hides COUNT from a plain split.
  'folded-instance': { id: 'folded-instance', recurringEventId: 'folded-master', start: { date: '2026-11-21' }, originalStartTime: { date: '2026-11-21' } },
  'folded-master': { id: 'folded-master', recurrence: ['RRULE:FREQ=DAILY;\r\n COUNT=30'], start: { date: '2026-11-01' } },
  'offsetless-master': { id: 'offsetless-master', recurrence: ['RRULE:FREQ=DAILY'], start: { dateTime: '2026-01-01T09:00:00', timeZone: 'Pacific/Kiritimati' } },
  'timed-master': { id: 'timed-master', recurrence: ['RRULE:FREQ=DAILY;COUNT=30', 'EXDATE:20261105T150000Z'], start: { dateTime: '2026-11-01T15:00:00Z' } },
  // The first occurrence of the all-day series, given by its occurrence id.
  'first-instance': { id: 'first-instance', recurringEventId: 'allday-master', start: { date: '2026-11-01' }, originalStartTime: { date: '2026-11-01' } },
  // A series that ended on 3 Nov, plus extra dates (RDATE) on 21 and 25 Nov.
  'rdate-instance': { id: 'rdate-instance', recurringEventId: 'rdate-master', start: { date: '2026-11-21' }, originalStartTime: { date: '2026-11-21' } },
  'rdate-master': { id: 'rdate-master', recurrence: ['RRULE:FREQ=DAILY;UNTIL=20261103', 'RDATE;VALUE=DATE:20261121,20261125'], start: { date: '2026-11-01' } },
  'count-rdate-instance': { id: 'count-rdate-instance', recurringEventId: 'count-rdate-master', start: { date: '2026-11-21' }, originalStartTime: { date: '2026-11-21' } },
  'count-rdate-master': { id: 'count-rdate-master', recurrence: ['RRULE:FREQ=DAILY;COUNT=3', 'RDATE;VALUE=DATE:20261121'], start: { date: '2026-11-01' } },
};

function recordCalendarRequests(patchReplies: Record<string, Record<string, unknown>> = {}): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const route = `${CALENDARS_ROOT}/:calendarId/events/:eventId`;
  mswServer.use(
    http.get(route, ({ params }) => {
      requests.push({ method: 'GET', calendarId: String(params.calendarId), eventId: String(params.eventId) });
      return HttpResponse.json(RECURRING_EVENTS[String(params.eventId)] ?? { id: String(params.eventId), summary: 'Old title' });
    }),
    http.patch(route, async ({ params, request }) => {
      const body = await request.json() as Record<string, unknown>;
      const query = new URL(request.url).searchParams;
      requests.push({
        method: 'PATCH', calendarId: String(params.calendarId), eventId: String(params.eventId),
        sendUpdates: query.get('sendUpdates'), supportsAttachments: query.get('supportsAttachments'), ifMatch: request.headers.get('if-match'), body,
      });
      return HttpResponse.json(patchReplies[String(params.eventId)] ?? { id: String(params.eventId), htmlLink: 'https://calendar.google.com/event?eid=x' });
    }),
    http.delete(route, ({ params }) => {
      requests.push({ method: 'DELETE', calendarId: String(params.calendarId), eventId: String(params.eventId) });
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return requests;
}

const NEW_TIMES = [{
  start: { dateTime: '2026-11-24T10:00:00Z' },
  end: { dateTime: '2026-11-24T11:00:00Z' },
}];

afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('manage_workspace_calendar_event update_time', () => {
  it('keeps the primary calendar and time-only patch when the new fields are omitted', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-1', action: 'update_time', new_times: NEW_TIMES,
    });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => [r.method, r.calendarId])).toEqual([['GET', 'primary'], ['PATCH', 'primary']]);
    expect(requests[1].sendUpdates).toBe('all');
    expect(requests[1].body).toEqual({ start: NEW_TIMES[0].start, end: NEW_TIMES[0].end });
  });

  it('renames and moves an event on the given calendar', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-2', action: 'update_time', new_times: NEW_TIMES, summary: 'New title', calendar_id: SHARED_CALENDAR,
    });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => [r.method, r.calendarId])).toEqual([['GET', SHARED_CALENDAR], ['PATCH', SHARED_CALENDAR]]);
    expect(requests[1].body).toMatchObject({ summary: 'New title', start: NEW_TIMES[0].start, end: NEW_TIMES[0].end });
  });

  it('renames without changing the time, and accepts the calendarId spelling', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-3', action: 'update_time', summary: 'Renamed only', calendarId: SHARED_CALENDAR,
    });

    expect(response.isError).toBeFalsy();
    expect(requests[1]).toMatchObject({ method: 'PATCH', calendarId: SHARED_CALENDAR });
    expect(requests[1].body).toEqual({ summary: 'Renamed only' });
  });

  it('changes the location alone, leaving the time and title as they are', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-loc', action: 'update_time', location: '1 Example Street, Springfield',
    });

    expect(response.isError).toBeFalsy();
    expect(requests[1]).toMatchObject({ method: 'PATCH', sendUpdates: 'all' });
    expect(requests[1].body).toEqual({ location: '1 Example Street, Springfield' });
  });

  it('takes the same fields as create in one update, and keeps replies of guests who stay', async () => {
    const requests = recordCalendarRequests();
    mswServer.use(http.get(`${CALENDARS_ROOT}/primary/events/evt-guests`, () => HttpResponse.json({
      id: 'evt-guests',
      etag: '"guests-v1"',
      attendees: [
        { email: 'alice@example.com', responseStatus: 'accepted' },
        { email: 'bob@example.com', responseStatus: 'declined' },
      ],
    })));
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-guests',
      action: 'update_time',
      description: 'Agenda attached',
      attendees: [{ email: 'Alice@example.com' }, { email: 'carol@example.com' }],
      expected_etag: '"guests-v1"',
      recurrence: ['RRULE:FREQ=WEEKLY'],
      reminders: { overrides: [{ method: 'popup', minutes: 10 }] },
      transparency: 'transparent',
      color_id: '5',
    });

    expect(response.isError).toBeFalsy();
    const patches = requests.filter(r => r.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({
      description: 'Agenda attached',
      attendees: [{ email: 'alice@example.com', responseStatus: 'accepted' }, { email: 'carol@example.com' }],
      recurrence: ['RRULE:FREQ=WEEKLY'],
      reminders: { overrides: [{ method: 'popup', minutes: 10 }], useDefault: false },
      transparency: 'transparent',
      colorId: '5',
    });
  });

  describe('guests added without a version', () => {
    // The event as Google has it now. Dave and the room were added after the caller's read, so the
    // caller neither saw them nor asked to remove them.
    const CURRENT_GUESTS = [
      { email: 'organizer@example.com', organizer: true, self: true, responseStatus: 'accepted' },
      { email: 'alice@example.com', displayName: 'Alice', responseStatus: 'accepted', comment: 'See you there' },
      { email: 'dave@example.com', optional: true, responseStatus: 'tentative', additionalGuests: 1 },
      { email: 'room-1@resource.example.com', resource: true, displayName: 'Room 1', responseStatus: 'accepted' },
    ];
    const READ_ETAG = '"guests-v7"';

    type Served = {
      /** The event at the second read, the one the write is made from, when it differs from the first. */
      later?: Record<string, unknown>;
      /** Google's answer to the write, in place of the event as written. */
      reply?: (body: Record<string, unknown>) => Response;
    };

    function serveCurrentEvent(eventId: string, event: Record<string, unknown> = {}, reads: RecordedRequest[] = [], served: Served = {}): RecordedRequest[] {
      const patches: RecordedRequest[] = [];
      mswServer.use(
        http.get(`${CALENDARS_ROOT}/primary/events/${eventId}`, () => {
          reads.push({ method: 'GET', calendarId: 'primary', eventId });
          const now = reads.length > 1 && served.later ? served.later : event;
          return HttpResponse.json({ id: eventId, etag: READ_ETAG, summary: 'Planning', attendees: CURRENT_GUESTS, ...now });
        }),
        // Google replies with the event as written, so the result can report from the reply.
        http.patch(`${CALENDARS_ROOT}/primary/events/${eventId}`, async ({ request }) => {
          const body = await request.json() as Record<string, unknown>;
          patches.push({
            method: 'PATCH', calendarId: 'primary', eventId,
            sendUpdates: new URL(request.url).searchParams.get('sendUpdates'), ifMatch: request.headers.get('if-match'), body,
          });
          if (served.reply) return served.reply(body);
          return HttpResponse.json({
            id: eventId, etag: '"guests-v8"', summary: 'Planning', attendees: CURRENT_GUESTS,
            htmlLink: 'https://calendar.google.com/event?eid=x', ...body,
          });
        }),
      );
      return patches;
    }

    it('adds a new guest to a guest-only edit, keeping every current guest and reply', async () => {
      const patches = serveCurrentEvent('evt-add');
      const call = await loadServer();

      // The caller's list is from an older read: it has Alice (in other case) and the new guest only.
      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-add', action: 'update_time',
        attendees: [{ email: 'Alice@example.com' }, { email: 'carol@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      expect(patches[0].ifMatch).toBe(READ_ETAG);
      expect(patches[0].sendUpdates).toBe('all');
      const written = patches[0].body?.attendees as Array<Record<string, unknown>>;
      expect(written).toHaveLength(CURRENT_GUESTS.length + 1);
      expect(written).toEqual(expect.arrayContaining([...CURRENT_GUESTS, { email: 'carol@example.com' }]));
      expect(Object.keys(patches[0].body ?? {})).toEqual(['attendees']);
      const result = JSON.parse(response.content[0].text);
      expect(result.guests).toMatchObject({ mode: 'add', result: 'added' });
      expect(JSON.stringify(result.guests.confirmed)).toContain('carol@example.com');
      expect(result.guests.notConfirmed).toBeUndefined();
      expect(result.guests.note).toBeUndefined();
    });

    it('claims only the guests Google\'s reply lists, not the ones it was sent', async () => {
      // Google accepts the write but its reply does not list carol.
      const patches = serveCurrentEvent('evt-unconfirmed', {}, [], {
        reply: () => HttpResponse.json({ id: 'evt-unconfirmed', etag: '"guests-v8"', attendees: CURRENT_GUESTS }),
      });
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-unconfirmed', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      const result = JSON.parse(response.content[0].text);
      // The write was asked to add, but the reply confirms no addition: never reported as added.
      expect(result.guests).toMatchObject({ mode: 'add', result: 'not_confirmed' });
      expect(result.guests.confirmed).toBeUndefined();
      expect(JSON.stringify(result.guests.notConfirmed)).toContain('carol@example.com');
      expect(result.guests.note).toContain('does not list');
    });

    it('confirms a new guest that Google\'s reply lists, even when the reply lists only some guests', async () => {
      const patches = serveCurrentEvent('evt-partial-reply', {}, [], {
        reply: () => HttpResponse.json({ id: 'evt-partial-reply', etag: '"guests-v8"', attendeesOmitted: true, attendees: [{ email: 'carol@example.com' }] }),
      });
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-partial-reply', action: 'update_time', attendees: [{ email: 'Carol@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      const result = JSON.parse(response.content[0].text);
      expect(result.guests).toMatchObject({ mode: 'add', result: 'added' });
      expect(JSON.stringify(result.guests.confirmed)).toContain('Carol@example.com');
      expect(result.guests.notConfirmed).toBeUndefined();
    });

    it('applies a time and title change with guests, adding the new guest and keeping the rest', async () => {
      const patches = serveCurrentEvent('evt-mixed');
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-mixed', action: 'update_time', new_times: NEW_TIMES, summary: 'Planning, moved',
        // carol twice, in two spellings: invited once.
        attendees: [{ email: 'alice@example.com' }, { email: 'carol@example.com' }, { email: 'Carol@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      expect(patches[0].ifMatch).toBe(READ_ETAG);
      expect(patches[0].body).toMatchObject({ summary: 'Planning, moved', start: NEW_TIMES[0].start, end: NEW_TIMES[0].end });
      const written = patches[0].body?.attendees as Array<Record<string, unknown>>;
      expect(written).toHaveLength(CURRENT_GUESTS.length + 1);
      expect(written).toEqual(expect.arrayContaining([...CURRENT_GUESTS, { email: 'carol@example.com' }]));
      expect(JSON.stringify(JSON.parse(response.content[0].text).guests.confirmed)).toContain('carol@example.com');
    });

    it('applies the other changes of a mixed edit that adds no one, leaving the guests as they are', async () => {
      const patches = serveCurrentEvent('evt-mixed-same');
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-mixed-same', action: 'update_time', summary: 'Planning, renamed',
        attendees: [{ email: 'alice@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({ summary: 'Planning, renamed' });
      const result = JSON.parse(response.content[0].text);
      expect(result.guests).toMatchObject({ mode: 'add', result: 'unchanged' });
      expect(result.guests.note).toContain('expected_etag');
    });

    it('refuses the guests of a cancelled event after reading it', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-gone-guests', { status: 'cancelled' }, reads);
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-gone-guests', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
      });

      expect(response.isError).toBe(true);
      expect(reads).toHaveLength(1);
      expect(response.content[0].text).toContain('cancelled');
      expect(patches).toEqual([]);
    });

    it('refuses the guests of an event read without a version', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-no-version', { etag: undefined }, reads);
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-no-version', action: 'update_time', summary: 'Planning, renamed', attendees: [{ email: 'carol@example.com' }],
      });

      expect(response.isError).toBe(true);
      expect(reads).toHaveLength(1);
      expect(response.content[0].text).toContain('without a usable version');
      expect(patches).toEqual([]);
    });

    it('refuses, without trying again, when another edit lands between the read and the write', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-race', {}, reads, {
        reply: () => HttpResponse.json({ error: { code: 412, message: 'Precondition Failed' } }, { status: 412 }),
      });
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-race', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
      });

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('The event changed while it was being edited');
      expect(patches).toHaveLength(1);
      expect(patches[0].ifMatch).toBe(READ_ETAG);
      expect(reads).toHaveLength(1);
    });

    it('checks the guest list before uploading a file given with it', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-omitted-file', { attendeesOmitted: true }, reads);
      let uploads = 0;
      mswServer.use(http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain' });
      }));
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-omitted-file', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
        attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
      });

      expect(response.isError).toBe(true);
      expect(reads).toHaveLength(1);
      expect(response.content[0].text).toMatch(/guest list.*incomplete/i);
      expect(uploads).toBe(0);
      expect(patches).toEqual([]);
    });

    it('checks the guest list again on the read the write is made from, after an upload', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-late-cancel', {}, reads, { later: { status: 'cancelled' } });
      let uploads = 0;
      mswServer.use(http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain', webViewLink: 'https://drive.google.com/file/d/uploaded-file/view' });
      }));
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-late-cancel', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
        attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
      });

      expect(response.isError).toBe(true);
      expect(reads).toHaveLength(2);
      expect(uploads).toBe(1);
      expect(response.content[0].text).toContain('cancelled');
      // The upload is reported, for attaching by ID next time rather than uploading again.
      expect(response.content[0].text).toContain('uploaded-file');
      expect(patches).toEqual([]);
    });

    it('refuses a guest edit when someone else changes the event while its file uploads', async () => {
      const reads: RecordedRequest[] = [];
      // Someone fixes the title while the file uploads: the second read has a newer version.
      const patches = serveCurrentEvent('evt-upload-race', {}, reads, { later: { etag: '"guests-v8"', summary: 'Planning (fixed)' } });
      let uploads = 0;
      mswServer.use(http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain', webViewLink: 'https://drive.google.com/file/d/uploaded-file/view' });
      }));
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-upload-race', action: 'update_time', summary: 'Planning, moved', attendees: [{ email: 'carol@example.com' }],
        attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
      });

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('The event changed while it was being edited');
      // The receipt names the uploaded file, to attach by ID next time rather than upload again.
      expect(response.content[0].text).toContain('uploaded-file');
      expect(reads).toHaveLength(2);
      expect(uploads).toBe(1);
      expect(patches).toEqual([]);
    });

    it('writes a guest edit with a file when the event is unchanged after the upload', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-upload-steady', {}, reads);
      let uploads = 0;
      mswServer.use(http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain', webViewLink: 'https://drive.google.com/file/d/uploaded-file/view' });
      }));
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-upload-steady', action: 'update_time', summary: 'Planning, moved', attendees: [{ email: 'carol@example.com' }],
        attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
      });

      expect(response.isError).toBeFalsy();
      expect(reads).toHaveLength(2);
      expect(uploads).toBe(1);
      expect(patches).toHaveLength(1);
      expect(patches[0].ifMatch).toBe(READ_ETAG);
      expect(patches[0].body).toMatchObject({ summary: 'Planning, moved' });
      expect(JSON.parse(response.content[0].text).guests).toMatchObject({ mode: 'add', result: 'added' });
    });

    it.each([
      ['a number', 42],
      ['an empty string', ''],
      ['null', null],
    ])('refuses a version given as %s, rather than treating it as no version', async (_label, version) => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-bad-version', {}, reads);
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-bad-version', action: 'update_time', attendees: [{ email: 'carol@example.com' }], expected_etag: version,
      });

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('expected_etag must be');
      expect(reads).toEqual([]);
      expect(patches).toEqual([]);
    });

    it('replaces the guest list exactly with the current version, removing guests left out', async () => {
      const patches = serveCurrentEvent('evt-replace');
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-replace', action: 'update_time', expected_etag: READ_ETAG,
        attendees: [{ email: 'Alice@example.com' }, { email: 'carol@example.com' }, { email: 'alice@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      expect(patches[0].ifMatch).toBe(READ_ETAG);
      expect(patches[0].body?.attendees).toEqual([CURRENT_GUESTS[1], { email: 'carol@example.com' }]);
      const result = JSON.parse(response.content[0].text);
      expect(result.guests).toMatchObject({ mode: 'replace', result: 'replaced' });
      expect(result.guests.note).toBeUndefined();
    });

    it.each([
      ['leaves the guests out', () => ({ id: 'evt-replace-reply', etag: '"guests-v8"' })],
      ['marks its guest list incomplete', () => ({ id: 'evt-replace-reply', etag: '"guests-v8"', attendeesOmitted: true, attendees: [CURRENT_GUESTS[1]] })],
      ['still lists a removed guest', () => ({ id: 'evt-replace-reply', etag: '"guests-v8"', attendees: [CURRENT_GUESTS[1], CURRENT_GUESTS[2]] })],
    ])('does not confirm a removal-only replacement whose reply %s', async (_label, reply) => {
      const patches = serveCurrentEvent('evt-replace-reply', {}, [], { reply: () => HttpResponse.json(reply()) });
      const call = await loadServer();

      // Only Alice stays: a replacement that removes guests and adds no one.
      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-replace-reply', action: 'update_time', expected_etag: READ_ETAG, attendees: [{ email: 'alice@example.com' }],
      });

      expect(response.isError).toBeFalsy();
      expect(patches).toHaveLength(1);
      expect(patches[0].body?.attendees).toEqual([CURRENT_GUESTS[1]]);
      const result = JSON.parse(response.content[0].text);
      expect(result.success).toBe(true);
      expect(result.guests).toMatchObject({ mode: 'replace', result: 'not_confirmed' });
      expect(result.guests.notConfirmed).toBeUndefined();
      expect(result.guests.note).toContain('does not show the whole new guest list');
    });

    it('changes nothing when an event read with an incomplete guest list would be rewritten', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-omitted', { attendeesOmitted: true }, reads);
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-omitted', action: 'update_time', attendees: [{ email: 'carol@example.com' }],
      });

      expect(response.isError).toBe(true);
      // Refused after reading the event, because of what the read showed.
      expect(reads).toHaveLength(1);
      expect(response.content[0].text).toMatch(/guest list.*incomplete/i);
      expect(patches).toEqual([]);
    });

    it('changes nothing for a guest-only edit that adds no one, and points to expected_etag for removals', async () => {
      const reads: RecordedRequest[] = [];
      const patches = serveCurrentEvent('evt-same', {}, reads);
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-same', action: 'update_time', attendees: [{ email: 'alice@example.com' }],
      });

      expect(response.isError).toBe(true);
      // Refused after reading the event and finding every guest given already invited.
      expect(reads).toHaveLength(1);
      expect(response.content[0].text).toContain('already invited');
      expect(response.content[0].text).toContain('expected_etag');
      expect(patches).toEqual([]);
    });
  });

  it('refuses a new guest list made from an older read, so a guest added since is not dropped', async () => {
    const requests = recordCalendarRequests();
    mswServer.use(http.get(`${CALENDARS_ROOT}/primary/events/evt-guests`, () => HttpResponse.json({
      id: 'evt-guests',
      etag: '"guests-v2"',
      attendees: [{ email: 'alice@example.com' }, { email: 'dave@example.com' }],
    })));
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-guests', action: 'update_time',
      attendees: [{ email: 'alice@example.com' }, { email: 'carol@example.com' }],
      expected_etag: '"guests-v1"',
    });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('The event changed while it was being edited');
    expect(requests.some(r => r.method === 'PATCH')).toBe(false);
  });

  it('refuses a stale guest list before uploading a file given with it', async () => {
    const requests = recordCalendarRequests();
    let uploads = 0;
    mswServer.use(
      http.get(`${CALENDARS_ROOT}/primary/events/evt-guests`, () => HttpResponse.json({
        id: 'evt-guests', etag: '"guests-v2"', attendees: [{ email: 'alice@example.com' }],
      })),
      http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain' });
      }),
    );
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-guests', action: 'update_time',
      attendees: [{ email: 'alice@example.com' }, { email: 'carol@example.com' }],
      attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
      expected_etag: '"guests-v1"',
    });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('The event changed while it was being edited');
    expect(response.content[0].text).not.toContain('uploaded to Drive');
    expect(uploads).toBe(0);
    expect(requests.some(r => r.method === 'PATCH')).toBe(false);
  });

  it('reads the event before uploading a file, so an event that cannot be reached leaves no file in Drive', async () => {
    let uploads = 0;
    mswServer.use(
      http.get(`${CALENDARS_ROOT}/team-calendar/events/evt-gone`, () => HttpResponse.json(
        { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } }, { status: 404 })),
      http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain' });
      }),
    );
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-gone', calendar_id: 'team-calendar', action: 'update_time',
      attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
    });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).not.toContain('uploaded to Drive');
    expect(uploads).toBe(0);
  });

  it('honours an etag given without guests, before any upload and before any write', async () => {
    const requests = recordCalendarRequests();
    let uploads = 0;
    mswServer.use(
      http.get(`${CALENDARS_ROOT}/primary/events/evt-guests`, () => HttpResponse.json({ id: 'evt-guests', etag: '"guests-v2"' })),
      http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain' });
      }),
    );
    const call = await loadServer();

    const withFile = await call('manage_workspace_calendar_event', {
      event_id: 'evt-guests', action: 'update_time', expected_etag: '"guests-v1"',
      attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
    });
    const titleOnly = await call('manage_workspace_calendar_event', {
      event_id: 'evt-guests', action: 'update_time', expected_etag: '"guests-v1"', summary: 'New title',
    });

    for (const response of [withFile, titleOnly]) {
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('The event changed while it was being edited');
    }
    expect(uploads).toBe(0);
    expect(requests.some(r => r.method === 'PATCH')).toBe(false);
  });

  it('leaves no file in Drive for an event that has been cancelled', async () => {
    const requests = recordCalendarRequests();
    let uploads = 0;
    mswServer.use(
      http.get(`${CALENDARS_ROOT}/primary/events/evt-cancelled`, () => HttpResponse.json({ id: 'evt-cancelled', etag: '"c1"', status: 'cancelled' })),
      http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain' });
      }),
    );
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-cancelled', action: 'update_time',
      attachments: [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }],
    });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('cancelled');
    expect(uploads).toBe(0);
    expect(requests.some(r => r.method === 'PATCH')).toBe(false);
  });

  describe('the new time an edit writes, checked before any upload', () => {
    const FILE = [{ content: Buffer.from('agenda bytes').toString('base64'), name: 'agenda.txt', mimeType: 'text/plain' }];

    function countUploads() {
      const counter = { uploads: 0 };
      mswServer.use(http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
        counter.uploads += 1;
        return HttpResponse.json({ id: 'uploaded-file', name: 'agenda.txt', mimeType: 'text/plain', webViewLink: 'https://drive.google.com/file/d/uploaded-file/view' });
      }));
      return counter;
    }

    it.each([
      ['a start time given as a number', [{ start: { dateTime: 20261124 }, end: NEW_TIMES[0].end }]],
      ['no end', [{ start: NEW_TIMES[0].start }]],
      ['a start with neither dateTime nor date', [{ start: { timeZone: 'Europe/London' }, end: NEW_TIMES[0].end }]],
      ['a start given as a plain string', [{ start: '2026-11-24T10:00:00Z', end: NEW_TIMES[0].end }]],
      ['an empty start time', [{ start: { dateTime: '' }, end: NEW_TIMES[0].end }]],
      ['a start time in words', [{ start: { dateTime: 'tomorrow' }, end: NEW_TIMES[0].end }]],
      ['a start on a day that does not exist', [{ start: { dateTime: '2026-02-30T10:00:00Z' }, end: NEW_TIMES[0].end }]],
      ['an end at an hour that does not exist', [{ start: NEW_TIMES[0].start, end: { dateTime: '2026-11-24T25:00:00Z' } }]],
      ['an all-day date without leading zeros', [{ start: { date: '2026-1-5' }, end: { date: '2026-01-06' } }]],
      ['an all-day date that does not exist', [{ start: { date: '2026-02-30' }, end: { date: '2026-03-01' } }]],
      ['an offset hour that does not exist', [{ start: { dateTime: '2026-11-24T10:00:00+24:00' }, end: NEW_TIMES[0].end }]],
      ['an offset minute that does not exist', [{ start: NEW_TIMES[0].start, end: { dateTime: '2026-11-24T11:00:00+05:60' } }]],
      ['an offset hour that does not exist, without a colon', [{ start: { dateTime: '2026-11-24T10:00+2400' }, end: NEW_TIMES[0].end }]],
      ['an offset minute that does not exist, without a colon', [{ start: NEW_TIMES[0].start, end: { dateTime: '2026-11-24T11:00:00+0560' } }]],
    ])('refuses %s with nothing read or uploaded', async (_label, newTimes) => {
      const requests = recordCalendarRequests();
      const counter = countUploads();
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-bad-time', action: 'update_time', new_times: newTimes, attachments: FILE,
      });

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('Invalid new_times');
      expect(response.content[0].text).toContain('dateTime');
      expect(counter.uploads).toBe(0);
      expect(requests).toEqual([]);
    });

    it.each([
      ['a timed entry with zones', [{ start: { dateTime: '2026-11-24T10:00:00', timeZone: 'Europe/London' }, end: { dateTime: '2026-11-24T11:00:00', timeZone: 'Europe/London' } }]],
      ['an all-day entry', [{ start: { date: '2026-11-24' }, end: { date: '2026-11-25' } }]],
      ['a UTC entry', NEW_TIMES],
      ['an entry with offsets, with and without a colon, and a fraction of a second', [{ start: { dateTime: '2026-11-24T10:00:00.250-06:00' }, end: { dateTime: '2026-11-24T11:00:00-0600' } }]],
      ['an entry in lowercase t and z', [{ start: { dateTime: '2026-11-24t10:00:00z' }, end: { dateTime: '2026-11-24t11:00:00z' } }]],
      ['an entry with a half-hour offset, with and without a colon', [{ start: { dateTime: '2026-11-24T10:00:00+05:30' }, end: { dateTime: '2026-11-24T11:00:00+0530' } }]],
      ['an entry with an offset or UTC and no seconds', [{ start: { dateTime: '2026-11-24T10:00Z' }, end: { dateTime: '2026-11-24T11:00+0530' } }]],
    ])('uploads and writes %s', async (_label, newTimes) => {
      const requests = recordCalendarRequests();
      const counter = countUploads();
      const call = await loadServer();

      const response = await call('manage_workspace_calendar_event', {
        event_id: 'evt-good-time', action: 'update_time', new_times: newTimes, attachments: FILE,
      });

      expect(response.isError).toBeFalsy();
      expect(counter.uploads).toBe(1);
      const patch = requests.find(r => r.method === 'PATCH');
      expect(patch?.body).toMatchObject({ start: newTimes[0].start, end: newTimes[0].end });
      // Google gets the caller's own spelling, not the one used for the check.
      expect([patch?.body.start.dateTime, patch?.body.end.dateTime]).toEqual([newTimes[0].start.dateTime, newTimes[0].end.dateTime]);
    });
  });

  it('asks Google to refuse the write if the event changed after a given etag was checked', async () => {
    const requests = recordCalendarRequests();
    mswServer.use(http.get(`${CALENDARS_ROOT}/primary/events/evt-title`, () => HttpResponse.json({ id: 'evt-title', etag: '"t1"', summary: 'Old title' })));
    const call = await loadServer();

    const withEtag = await call('manage_workspace_calendar_event', { event_id: 'evt-title', action: 'update_time', summary: 'New title', expected_etag: '"t1"' });
    const withoutEtag = await call('manage_workspace_calendar_event', { event_id: 'evt-title', action: 'update_time', summary: 'Newer title' });

    expect(withEtag.isError).toBeFalsy();
    expect(withoutEtag.isError).toBeFalsy();
    const patches = requests.filter(r => r.method === 'PATCH');
    expect(patches.map(r => r.ifMatch)).toEqual(['"t1"', null]);
  });

  it('returns the etag with an event read, for an edit of its guests', async () => {
    mswServer.use(http.get(`${CALENDARS_ROOT}/primary/events/evt-read`, () => HttpResponse.json({
      id: 'evt-read', etag: '"read-v3"', summary: 'Planning',
      start: { dateTime: '2026-01-05T10:00:00Z' }, end: { dateTime: '2026-01-05T11:00:00Z' },
    })));
    const call = await loadServer();

    const response = await call('get_workspace_calendar_event', { event_id: 'evt-read' });

    expect(response.isError).toBeFalsy();
    expect(response.content[0].text).toContain('read-v3');
  });

  it('adds a Drive file to the attachments the event already has', async () => {
    const requests = recordCalendarRequests();
    const existing = { fileId: 'old-file', fileUrl: 'https://drive.google.com/file/d/old-file/view', title: 'Notes.pdf', mimeType: 'application/pdf' };
    mswServer.use(
      http.get(`${CALENDARS_ROOT}/primary/events/evt-files`, () => HttpResponse.json({ id: 'evt-files', attachments: [existing] })),
      http.get('https://www.googleapis.com/drive/v3/files/:fileId', ({ params }) => HttpResponse.json({
        id: String(params.fileId), name: 'Agenda.pdf', mimeType: 'application/pdf',
        webViewLink: `https://drive.google.com/file/d/${String(params.fileId)}/view`,
      })),
    );
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-files', action: 'update_time',
      attachments: [{ driveFileId: 'new-file', name: 'Agenda.pdf', mimeType: 'application/pdf' }],
    });

    expect(response.isError).toBeFalsy();
    const patch = requests.find(r => r.method === 'PATCH');
    expect(patch?.supportsAttachments).toBe('true');
    expect(patch?.body).toEqual({ attachments: [
      existing,
      { fileUrl: 'https://drive.google.com/file/d/new-file/view', title: 'Agenda.pdf', mimeType: 'application/pdf' },
    ] });
  });

  it('leaves a field given as null untouched rather than clearing it', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-null', action: 'update_time', location: 'Room 4', description: null,
    });

    expect(response.isError).toBeFalsy();
    expect(requests.find(r => r.method === 'PATCH')?.body).toEqual({ location: 'Room 4' });
  });

  it('refuses a guest with an invalid email before any request', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-bad-guest', action: 'update_time', attendees: [{ email: 'not-an-email' }],
    });

    expect(response.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('still refuses update_time with neither a new time nor any field to change', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', { event_id: 'evt-4', action: 'update_time' });

    expect(response.isError).toBe(true);
    expect(requests.some(r => r.method === 'PATCH')).toBe(false);
  });

  it('refuses an empty title', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-5', action: 'update_time', summary: '   ',
    });

    expect(response.isError).toBe(true);
    expect(requests).toEqual([]);
  });
});

describe('delete_workspace_calendar_event calendar_id', () => {
  it('deletes from the primary calendar when calendar_id is omitted', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: 'evt-6' });

    expect(response.isError).toBeFalsy();
    expect(requests).toEqual([{ method: 'DELETE', calendarId: 'primary', eventId: 'evt-6' }]);
  });

  it('deletes from the given calendar', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: 'evt-7', calendar_id: SHARED_CALENDAR });

    expect(response.isError).toBeFalsy();
    expect(requests).toEqual([{ method: 'DELETE', calendarId: SHARED_CALENDAR, eventId: 'evt-7' }]);
  });

  it('ends a recurring series from an instance on the given calendar', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', {
      event_id: 'instance-event', calendar_id: SHARED_CALENDAR, deletion_scope: 'this_and_following',
    });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => [r.method, r.calendarId, r.eventId])).toEqual([
      ['GET', SHARED_CALENDAR, 'instance-event'],
      ['GET', SHARED_CALENDAR, 'master-event'],
      ['PATCH', SHARED_CALENDAR, 'master-event'],
      ['DELETE', SHARED_CALENDAR, 'instance-event'],
    ]);
  });

  it('deletes the whole series for this_and_following from its first occurrence (the master)', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', {
      event_id: 'master-event', calendar_id: SHARED_CALENDAR, deletion_scope: 'this_and_following',
    });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => [r.method, r.calendarId, r.eventId])).toEqual([
      ['GET', SHARED_CALENDAR, 'master-event'],
      ['DELETE', SHARED_CALENDAR, 'master-event'],
    ]);
  });

  it('deletes the series, not only the occurrence, for entire_series given an occurrence id', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', {
      event_id: 'instance-event', calendar_id: SHARED_CALENDAR, deletion_scope: 'entire_series',
    });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => [r.method, r.calendarId, r.eventId])).toEqual([
      ['GET', SHARED_CALENDAR, 'instance-event'],
      ['DELETE', SHARED_CALENDAR, 'master-event'],
    ]);
  });
});

describe('delete_workspace_calendar_event this_and_following cut-off', () => {
  const patchedRecurrence = (requests: RecordedRequest[]) => requests.find(r => r.method === 'PATCH')?.body?.recurrence;
  const changes = (requests: RecordedRequest[]) => requests.filter(r => r.method !== 'GET');

  it('keeps the day before an all-day occurrence whatever the machine timezone', async () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: 'allday-instance', deletion_scope: 'this_and_following' });

    expect(response.isError).toBeFalsy();
    expect(patchedRecurrence(requests)).toEqual(['RRULE:FREQ=DAILY;UNTIL=20261101']);
    expect(requests.filter(r => r.method === 'DELETE').map(r => r.eventId)).toEqual(['allday-instance']);
  });

  it('ends a timed series one second before the occurrence, in UTC, replacing COUNT', async () => {
    vi.stubEnv('TZ', 'Pacific/Auckland');
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: 'timed-instance', deletion_scope: 'this_and_following' });

    expect(response.isError).toBeFalsy();
    expect(patchedRecurrence(requests)).toEqual(['RRULE:FREQ=DAILY;UNTIL=20261121T145959Z', 'EXDATE:20261105T150000Z']);
  });

  it('deletes the whole series when its first occurrence is given by occurrence id', async () => {
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: 'first-instance', deletion_scope: 'this_and_following' });

    expect(response.isError).toBeFalsy();
    expect(requests.map(r => `${r.method} ${r.eventId}`)).toEqual(['GET first-instance', 'GET allday-master', 'DELETE allday-master']);
  });

  // Everything outside the plain case is refused before any change, with what to do instead.
  it.each([
    ['a moved occurrence', 'moved-instance'],
    ['a series with extra one-off dates', 'rdate-instance'],
    ['a counted series with extra one-off dates', 'count-rdate-instance'],
    ['a series start without an exact offset (round-3 probe, machine in Honolulu)', 'offsetless-instance'],
    ['a folded repeat rule (round-4 probe)', 'folded-instance'],
  ])('refuses %s, changing nothing', async (_label, eventId) => {
    vi.stubEnv('TZ', 'Pacific/Honolulu');
    const requests = recordCalendarRequests();
    const call = await loadServer();

    const response = await call('delete_workspace_calendar_event', { event_id: eventId, deletion_scope: 'this_and_following' });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('one by one');
    expect(changes(requests)).toEqual([]);
  });
});

describe('dot-only ids', () => {
  it.each([
    ['delete_workspace_calendar_event', { event_id: '..', calendar_id: SHARED_CALENDAR }],
    ['delete_workspace_calendar_event', { event_id: 'evt-8', calendar_id: '..' }],
    ['manage_workspace_calendar_event', { event_id: '.', action: 'update_time', summary: 'x' }],
    ['get_workspace_calendar_event', { event_id: '..' }],
  ])('%s refuses %j before any request', async (tool, args) => {
    const requests = recordCalendarRequests();
    // A dot segment collapses the URL (".../events/.." becomes ".../calendars/x/"), so the
    // event route above never sees it: record every Calendar request, whatever its path.
    const anyCalendarRequest: string[] = [];
    mswServer.use(http.all('https://www.googleapis.com/calendar/*', ({ request }) => {
      anyCalendarRequest.push(`${request.method} ${new URL(request.url).pathname}`);
      return HttpResponse.json({}, { status: 200 });
    }));
    const call = await loadServer();

    const response = await call(tool, args);

    expect(response.isError).toBe(true);
    expect(requests).toEqual([]);
    expect(anyCalendarRequest).toEqual([]);
  });
});

function recordCompleteInvitation(eventId: string, otherGuests: Array<{ email: string; organizer: boolean; responseStatus: string }> = []) {
  const event = { id: eventId, etag: '"invite-v1"', status: 'confirmed' };
  const attendee = { email: EMAIL, responseStatus: 'needsAction' };
  const requests = recordCalendarRequests({
    [eventId]: {
      ...event, etag: '"invite-v2"', htmlLink: 'https://calendar.google.com/event?eid=x',
      attendees: [...otherGuests, { ...attendee, responseStatus: 'accepted' }],
    },
  });
  mswServer.use(http.get(`${CALENDARS_ROOT}/primary/events/${eventId}`, () => HttpResponse.json({
    ...event, attendees: [...otherGuests, attendee],
  })));
  return requests;
}

describe('manage_workspace_calendar_event replies', () => {
  it('ignores edit-only fields such as guests when accepting', async () => {
    const requests = recordCompleteInvitation('evt-reply');
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: 'evt-reply', action: 'accept', attendees: [{}],
    });

    expect(response.isError).toBeFalsy();
    expect(requests.some(r => r.method === 'PATCH')).toBe(true);
  });
});

describe('respond_to_workspace_calendar_event', () => {
  it('advertises only the documented reply actions', async () => {
    const list = (await startServer()).get('tools/list') as unknown as
      ((request: unknown, extra: unknown) => Promise<{ tools: Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }> }>);
    const { tools } = await list({ method: 'tools/list', params: {} }, {});

    const rsvp = tools.find(tool => tool.name === 'respond_to_workspace_calendar_event');
    expect(rsvp?.inputSchema.properties.action.enum).toEqual(['accept', 'decline', 'tentative', 'propose_new_time']);
  });

  it('checks the action at the registration every name of the tool resolves to', async () => {
    const { respondToEventSchema } = await import('../src/tools/register/calendar.js');
    for (const action of ['accept', 'decline', 'tentative', 'propose_new_time']) {
      expect(respondToEventSchema.safeParse({ action }).success).toBe(true);
    }
    // Edits belong to manage_workspace_calendar_event.
    expect(respondToEventSchema.safeParse({ action: 'update_time' }).success).toBe(false);
  });

  it.each([
    'respond_to_workspace_calendar_event',
    'respond_to_event',
    'rsvp_workspace_calendar_event',
  ])('%s accepts, changing only the account\'s own reply', async (tool) => {
    const requests = recordCompleteInvitation('evt-invite', [
      { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
    ]);
    const call = await loadServer();

    const response = await call(tool, { event_id: 'evt-invite', action: 'accept' });

    expect(response.isError).toBeFalsy();
    const patches = requests.filter(r => r.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].ifMatch).toBe('"invite-v1"');
    expect(patches[0].body).toEqual({ attendees: [
      { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
      { email: EMAIL, responseStatus: 'accepted' },
    ] });
  });
});
