import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { unwrapUntrusted } from '../src/utils/untrusted-content.js';
import { mswServer } from './fixtures/setup.js';
import { cleanupToolServer, loadToolServer, TOOL_CALL_EMAIL } from './fixtures/tool-call.js';

const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const EVENT_ID = 'a4d90f5b73';
const NAMED_PRIMARY = 'f7a930be26';
const SHARED_CALENDAR = 'c0d625a91b';
const HTML_LINK = 'https://calendar.google.com/event?eid=a4d90f5b73';
const ATTENDEE = { email: TOOL_CALL_EMAIL, responseStatus: 'needsAction' };
const ACCEPTED = { ...ATTENDEE, responseStatus: 'accepted' };
const PARTIAL = {
  id: EVENT_ID, etag: '"v1"', status: 'confirmed', summary: 'Weekly planning', attendeesOmitted: true,
  attendees: [ATTENDEE, { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' }],
};

const eventUrl = (calendarId = 'primary') => `${CALENDAR_API}/calendars/${calendarId}/events/${EVENT_ID}`;
const calendarListUrl = (calendarId: string) => `${CALENDAR_API}/users/me/calendarList/${calendarId}`;

function serveCalendar(...routes: [request: string, ...replies: Response[]][]) {
  const repliesByRoute = new Map(routes.map(([request, ...replies]) => [request, replies]));
  const requests: string[] = [];
  const unmatched: string[] = [];
  const patches: Array<{ ifMatch: string | null; sendUpdates: string | null; body: unknown }> = [];
  mswServer.use(http.all('*', async ({ request }) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.origin}${url.pathname}${request.method === 'PATCH' ? '' : url.search}`;
    requests.push(route);
    if (request.method === 'PATCH') {
      patches.push({
        ifMatch: request.headers.get('if-match'),
        sendUpdates: url.searchParams.get('sendUpdates'),
        body: await request.json(),
      });
    }
    const reply = repliesByRoute.get(route)?.shift();
    if (reply) return reply;
    unmatched.push(route);
    return HttpResponse.json({ error: { code: 400, message: 'Unexpected fixture request' } }, { status: 400 });
  }));
  return { requests, patches, unmatched };
}

function partialReply(etag: string, summary = PARTIAL.summary) {
  return HttpResponse.json({ ...PARTIAL, etag, summary, attendees: [ACCEPTED], htmlLink: HTML_LINK });
}

function participantPatch(ifMatch: string) {
  return { ifMatch, sendUpdates: 'all', body: { attendeesOmitted: true, attendees: [ACCEPTED] } };
}

async function respondToInvitation(calendarId?: string, action = 'accept', tool = 'respond_to_workspace_calendar_event') {
  const call = await loadToolServer();
  return call(tool, { event_id: EVENT_ID, calendar_id: calendarId, action });
}

function expectConfirmed(response: Awaited<ReturnType<typeof respondToInvitation>>, action = 'accept') {
  expect(response.isError).toBeFalsy();
  const result = JSON.parse(response.content[0].text);
  expect(result.success).toBe(true);
  expect(unwrapUntrusted(result.status)).toBe('completed');
  expect(unwrapUntrusted(result.action)).toBe(action);
  expect(unwrapUntrusted(result.eventId)).toBe(EVENT_ID);
  expect(unwrapUntrusted(result.htmlLink)).toBe(HTML_LINK);
}

afterEach(cleanupToolServer);

const conflict = () => HttpResponse.json({ error: { code: 412, message: 'Precondition Failed' } }, { status: 412 });
const signInRequired = () => HttpResponse.json({ error: { code: 401, message: 'Invalid Credentials' } }, { status: 401 });

describe('Calendar RSVP request contract', () => {
  it('sends a conditional participant-only reply from an incomplete snapshot', async () => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL)],
      [`PATCH ${url}`, partialReply('"v2"')],
    );

    const response = await respondToInvitation();

    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"')]);
    expectConfirmed(response);
  });

  it('sends a fresh participant-only reply after a definite title-edit conflict', async () => {
    const url = eventUrl();
    const newTitle = 'Weekly planning check-in';
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL), HttpResponse.json({ ...PARTIAL, etag: '"v2"', summary: newTitle })],
      [`PATCH ${url}`, conflict(), partialReply('"v3"', newTitle)],
    );

    const response = await respondToInvitation();

    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`, `GET ${url}`, `PATCH ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"'), participantPatch('"v2"')]);
    expectConfirmed(response);
  });

  it('verifies a named primary calendar before replying on the selected copy', async () => {
    const url = eventUrl(NAMED_PRIMARY);
    const lookup = calendarListUrl(NAMED_PRIMARY);
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL)],
      [`GET ${lookup}`, HttpResponse.json({ id: NAMED_PRIMARY, primary: true })],
      [`PATCH ${url}`, partialReply('"v2"')],
    );

    const response = await respondToInvitation(NAMED_PRIMARY);

    expect(requests).toEqual([`GET ${url}`, `GET ${lookup}`, `PATCH ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"')]);
    expectConfirmed(response);
  });

  it.each([
    ['a self row', { email: 'team-calendar@example.com', self: true, responseStatus: 'needsAction' }],
    ['an account row without copy evidence', ATTENDEE],
  ])('refuses a participant-only reply on a shared calendar with only %s', async (_label, attendee) => {
    const url = eventUrl(SHARED_CALENDAR);
    const lookup = calendarListUrl(SHARED_CALENDAR);
    const snapshot = { ...PARTIAL, attendees: [attendee] };
    const { requests, patches, unmatched } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(snapshot), HttpResponse.json(snapshot)],
      [`GET ${lookup}`, HttpResponse.json({ id: SHARED_CALENDAR, primary: false })],
    );

    const response = await respondToInvitation(SHARED_CALENDAR);

    expect(requests).toEqual([`GET ${url}`, `GET ${lookup}`, `GET ${url}`]);
    expect(patches).toHaveLength(0);
    expect(unmatched).toEqual([]);
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('Open the invitation on your primary calendar in Google Calendar and reply there.');
  });

  it.each([
    ['decline', 'declined', 'respond_to_event'],
    ['tentative', 'tentative', 'rsvp_workspace_calendar_event'],
  ])('records %s on a complete named copy for the connected attendee only', async (action, responseStatus, tool) => {
    const url = eventUrl(SHARED_CALENDAR);
    const otherGuest = { email: 'team-calendar@example.com', self: true, responseStatus: 'accepted' };
    const snapshot = { ...PARTIAL, attendeesOmitted: false, attendees: [otherGuest, ATTENDEE] };
    const attendees = [otherGuest, { ...ATTENDEE, responseStatus }];
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(snapshot)],
      [`PATCH ${url}`, HttpResponse.json({ ...snapshot, attendees, htmlLink: HTML_LINK })],
    );

    expectConfirmed(await respondToInvitation(SHARED_CALENDAR, action, tool), action);
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`]);
    expect(patches).toEqual([{ ifMatch: '"v1"', sendUpdates: 'all', body: { attendees } }]);
  });

  it('uses the self attendee address for an alias on the connected primary calendar', async () => {
    const url = eventUrl();
    const alias = { email: 'alias@example.com', self: true, responseStatus: 'needsAction' };
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json({ ...PARTIAL, attendees: [alias] })],
      [`PATCH ${url}`, HttpResponse.json({ ...PARTIAL, attendees: [{ ...alias, responseStatus: 'accepted' }], htmlLink: HTML_LINK })],
    );

    expectConfirmed(await respondToInvitation());
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`]);
    expect(patches).toEqual([{ ifMatch: '"v1"', sendUpdates: 'all',
      body: { attendeesOmitted: true, attendees: [{ email: alias.email, responseStatus: 'accepted' }] } }]);
  });

  it.each([
    ['no attendee evidence', { ...PARTIAL, attendeesOmitted: false, attendees: PARTIAL.attendees.slice(1) },
      'Open the invitation on your primary calendar', 2],
    ['no version', { ...PARTIAL, etag: undefined }, 'usable event version', 2],
    ['a weak version', { ...PARTIAL, etag: 'W/"v1"' }, 'usable event version', 2],
    ['a cancelled invitation', { ...PARTIAL, status: 'cancelled' }, 'check that it is still on the selected calendar', 1],
  ] as const)('leaves the invitation alone when there is %s', async (_reason, snapshot, guidance, reads) => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, ...Array.from({ length: reads }, () => HttpResponse.json(snapshot))],
    );

    const response = await respondToInvitation();
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain(guidance);
    expect(requests).toEqual(Array(reads).fill(`GET ${url}`));
    expect(patches).toHaveLength(0);
  });

  it('returns a reply already recorded on the fresh event after a definite conflict', async () => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL), partialReply('"v2"')],
      [`PATCH ${url}`, conflict()],
    );

    expectConfirmed(await respondToInvitation());
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`, `GET ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"')]);
  });

  it.each([
    ['a different participant', { email: 'alias@example.com', self: true, responseStatus: 'needsAction' }],
    ['no prior response', { email: TOOL_CALL_EMAIL }],
  ])('stops after a definite conflict when the fresh event shows %s', async (_reason, attendee) => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL), HttpResponse.json({ ...PARTIAL, etag: '"v2"', attendees: [attendee] })],
      [`PATCH ${url}`, conflict()],
    );

    const response = await respondToInvitation();
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('so the event was not changed');
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`, `GET ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"')]);
  });

  it.each([
    ['the verification read', false],
    ['the conditional retry', true],
  ] as const)('ends conflict recovery when %s requires sign-in', async (_step, retry) => {
    vi.stubEnv('GOOGLE_WORKSPACE_DISABLE_REFRESH', '0');
    const url = eventUrl();
    const get = `GET ${url}`;
    const patch = `PATCH ${url}`;
    const { requests, patches, unmatched } = serveCalendar(
      [get, HttpResponse.json(PARTIAL),
        retry ? HttpResponse.json({ ...PARTIAL, etag: '"v2"', summary: 'Weekly planning check-in' }) : signInRequired()],
      [patch, conflict(), ...(retry ? [signInRequired()] : [])],
    );

    const response = await respondToInvitation();

    expect(requests).toEqual(retry ? [get, patch, get, patch] : [get, patch, get]);
    expect(patches).toEqual(retry ? [participantPatch('"v1"'), participantPatch('"v2"')] : [participantPatch('"v1"')]);
    expect(unmatched).toEqual([]);
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('This attempt did not apply your reply.');
    expect(response.content[0].text).toContain('Open the invitation in Google Calendar with the connected account.');
    expect(response.content[0].text).not.toMatch(/check the result before|may already have|may have run/i);
  });

  it('reports an unconfirmed reply and sends one PATCH when the confirming read requires sign-in', async () => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json({ ...PARTIAL, attendeesOmitted: false }), signInRequired()],
      [`PATCH ${url}`, HttpResponse.json({ id: EVENT_ID, etag: '"v2"', htmlLink: HTML_LINK })],
    );

    const response = await respondToInvitation();

    expect(patches).toHaveLength(1);
    expect(response.isError).toBe(true);
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`, `GET ${url}`]);
    expect(response.content[0].text).toMatch(/check (?:the result first|(?:in )?(?:Google )?Calendar)/i);
  });

  it.each([true, false])('checks a sparse PATCH reply once (confirmed by the read: %s)', async confirmed => {
    const url = eventUrl();
    const { requests, patches } = serveCalendar(
      [`GET ${url}`, HttpResponse.json(PARTIAL), confirmed ? partialReply('"v2"') : HttpResponse.json(PARTIAL)],
      [`PATCH ${url}`, HttpResponse.json({ id: EVENT_ID, etag: '"v2"' })],
    );

    const response = await respondToInvitation();
    expect(requests).toEqual([`GET ${url}`, `PATCH ${url}`, `GET ${url}`]);
    expect(patches).toEqual([participantPatch('"v1"')]);
    if (confirmed) {
      expectConfirmed(response);
    } else {
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(/check (?:the result first|(?:in )?(?:Google )?Calendar)/i);
    }
  });
});
