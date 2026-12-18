import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mswServer } from './fixtures/setup.js';

/**
 * Changing a repeating series' time must keep what the person did to single entries of it: one moved,
 * one deleted, one renamed. Google keys those single-entry changes to each entry's original start, so
 * a new series time leaves them behind and the series comes back as it was first written: a Tuesday
 * moved to 11:00 by hand goes back to the new series time, and one deleted by hand comes back. The fake
 * calendar below behaves that way; the tool has to put them back, and say
 * plainly which ones it could not keep.
 */

const EMAIL = 'user@example.com';
const CALENDARS_ROOT = 'https://www.googleapis.com/calendar/v3/calendars';
const MASTER = 'tue-series';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type ToolResponse = { isError?: boolean; content: Array<{ text: string }> };
type Slot = { dateTime: string; timeZone?: string };
type Attendee = { email: string; optional?: boolean; responseStatus?: string };
type Reminders = { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
type Override = { status?: 'cancelled' | 'tentative'; start?: Slot; end?: Slot; summary?: string; description?: string; location?: string; attendees?: Attendee[]; attendeesOmitted?: boolean; reminders?: Reminders };

/** Google's patch: a nested object is merged into what is there, and a key set to null is removed. */
function mergePatch(base: unknown, patch: unknown): unknown {
  const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!plain(patch) || !plain(base)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

let directory: string | undefined;

async function loadServer() {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-series-time-'));
  const credentials = path.join(directory, 'credentials');
  fs.mkdirSync(credentials);
  fs.writeFileSync(path.join(directory, 'accounts.json'), JSON.stringify({ accounts: [{ email: EMAIL, category: 'work' }] }));
  fs.writeFileSync(path.join(credentials, 'user-example-com.token.json'), JSON.stringify({
    access_token: 'test-access-token',
    refresh_token: 'test-refresh-token',
    expiry_date: Date.now() + 3_600_000,
    scope: 'https://www.googleapis.com/auth/calendar',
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
    server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<ToolResponse>> };
  };
  const handler = server.server._requestHandlers.get('tools/call');
  if (!handler) throw new Error('Tool call handler is not registered');
  return async (name: string, args: Record<string, unknown>): Promise<ToolResponse> => handler({
    method: 'tools/call',
    params: { name, arguments: { email: EMAIL, ...args } },
  }, {});
}

/** The moment a time stands for, as Google reads it: one written without an offset is in its own time zone. */
function instantOf(slot: Slot) {
  if (/(Z|[+-]\d\d:\d\d)$/.test(slot.dateTime)) return Date.parse(slot.dateTime);
  const asUtc = Date.parse(`${slot.dateTime}Z`);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: slot.timeZone ?? 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(asUtc)).map(part => [part.type, part.value]));
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - (wall - asUtc);
}
const utc = (slot: Slot, timeZone: string): Slot => ({ dateTime: new Date(instantOf(slot)).toISOString().replace('.000', ''), timeZone: slot.timeZone ?? timeZone });

const compact = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * A weekly series on a fake Google Calendar, by default in UTC (London in winter). Single-entry changes are
 * keyed by the entry's original start, as Google keys them: when the series' own start moves, they no
 * longer match any entry and are lost. Times come back in UTC, as Google's do for a calendar set to UTC
 * whatever the series' own zone. A note cleared on one entry is left out, as Google leaves it out.
 * Extra starts are dates added to the rule (an RDATE): another entry of the series, possibly on a day it already has one.
 */
function fakeGoogleSeries(options: { start?: string; end?: string; timeZone?: string; description?: string; location?: string; attendees?: Attendee[]; reminders?: Reminders; failReadBack?: boolean; extraStarts?: string[];
  /** Changes someone else makes to single entries just after the series is written, keyed by original start. */
  othersAfterSeriesWrite?: Array<[string, Override]>;
  /** A change someone else makes to one entry just before the tool writes to it, keyed by original start. */
  othersBeforeEntryWrite?: [string, Override];
  /** A second edit to the raced entry, just before the tool retries its write. */
  othersBeforeRetryEntryWrite?: [string, Override];
  /** A title someone else gives the whole series just before the tool writes to one entry, keyed by that entry's original start. */
  seriesTitleBeforeEntryWrite?: [string, string];
  /** Guests' replies to the whole series that arrive just after the series is written. */
  repliesToSeriesAfterWrite?: Attendee[];
  /** Fail all post-write series reads, only the first, or only those after an occurrence write races. */
  failSeriesReadAfterWrite?: boolean | 'first' | 'after-race';
  /** Guests' replies to the whole series that arrive while the series cannot be read. */
  repliesToSeriesDuringFailedRead?: Attendee[];
  /** Guests' replies to the whole series that arrive after the entries are listed, just before the series is read again. */
  repliesToSeriesBeforeSeriesRead?: Attendee[];
  /** Guests' replies to the whole series that arrive after the entries are listed, just before a single entry is read again. */
  repliesToSeriesBeforeEntryRead?: Attendee[];
  /** An edit someone makes to the whole series after the entries are listed, just before a single entry is read again. */
  seriesEditBeforeEntryRead?: { location?: string; description?: string; end?: Slot };
  /** An edit someone makes to the whole series just after it is written, before its entries are listed. */
  seriesEditAfterWrite?: { summary?: string; end?: Slot; attendeesOmitted?: boolean };
  /** A rename after the entries are listed, just before the parent is read. */
  seriesTitleBeforeSeriesRead?: string;
  /** A single entry cannot be read on its own once the series has been written. */
  failEntryReadAfterWrite?: boolean | 'after-race';
  /** Omit the tag on snapshots of this date after the series write, optionally only after a race. */
  omitEntryTag?: { original: string; afterRace?: boolean } } = {}) {
  const master = {
    id: MASTER,
    summary: 'Tuesday session',
    description: options.description,
    location: options.location,
    attendees: options.attendees,
    reminders: options.reminders,
    recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261224T235959Z'],
    start: { dateTime: options.start ?? '2026-12-01T09:30:00Z', timeZone: options.timeZone ?? 'Europe/London' } as Slot,
    end: { dateTime: options.end ?? '2026-12-01T10:00:00Z', timeZone: options.timeZone ?? 'Europe/London' } as Slot,
  };
  let seriesChanged = false;
  let entryWrites = 0;
  let seriesReadsAfterWrite = 0;
  let raced = false;
  const entryAttempts: Array<{ original: string; tag: string | null; version: unknown }> = [];
  const entryReads: string[] = [];
  let overrides = new Map<string, Override>();
  const until = Date.parse('2026-12-24T23:59:59Z');

  const instances = (showDeleted: boolean) => {
    const length = Date.parse(master.end.dateTime) - Date.parse(master.start.dateTime);
    const out: Array<Record<string, unknown>> = [];
    const starts: number[] = [];
    for (let at = Date.parse(master.start.dateTime); at <= until; at += WEEK_MS) starts.push(at);
    starts.push(...(options.extraStarts ?? []).map(start => Date.parse(start)));
    for (const at of starts.sort((a, b) => a - b)) {
      const original = new Date(at).toISOString().replace('.000', '');
      const change = overrides.get(original) ?? {};
      if (change.status === 'cancelled' && !showDeleted) continue;
      out.push({
        id: `${MASTER}_${compact(original)}`,
        // Model a change in the occurrence version when its projected values change.
        etag: `"${Buffer.from(JSON.stringify([change, master])).toString('base64url')}"`,
        recurringEventId: MASTER,
        status: change.status ?? 'confirmed',
        summary: change.summary ?? master.summary,
        description: change.description === '' ? undefined : change.description ?? master.description,
        location: change.location ?? master.location,
        attendees: change.attendees ?? master.attendees,
        attendeesOmitted: change.attendeesOmitted,
        reminders: change.reminders ?? master.reminders,
        originalStartTime: { dateTime: original, timeZone: master.start.timeZone },
        start: change.start ?? { dateTime: original, timeZone: master.start.timeZone },
        end: change.end ?? { dateTime: new Date(at + length).toISOString().replace('.000', ''), timeZone: master.start.timeZone },
      });
    }
    return out;
  };
  const instanceById = (id: string) => instances(true).find(entry => entry.id === id);
  const originalOf = (entry: Record<string, unknown>) => (entry.originalStartTime as Slot).dateTime;
  const snapshot = (entry: Record<string, unknown>) => {
    if (entry.status === 'cancelled') {
      const { id, status, recurringEventId, originalStartTime } = entry;
      return { id, status, recurringEventId, originalStartTime };
    }
    const omit = options.omitEntryTag;
    return seriesChanged && omit?.original === originalOf(entry) && (!omit.afterRace || raced)
      ? { ...entry, etag: undefined }
      : entry;
  };

  /** The person's own changes, made in Google Calendar before the tool's call. */
  const personChanges = () => {
    overrides.set('2026-12-08T09:30:00Z', { start: { dateTime: '2026-12-08T11:00:00Z' }, end: { dateTime: '2026-12-08T11:30:00Z' } });
    overrides.set('2026-12-15T09:30:00Z', { status: 'cancelled' });
    overrides.set('2026-12-22T09:30:00Z', { summary: 'Tuesday session (with Priya)' });
  };

  /** The entry about to be written, after anyone else's change to it; 'changed' if it no longer has the version the write names. */
  const beforeEntryWrite = (id: string, request: Request) => {
    const before = instanceById(id);
    if (!before) return undefined;
    const original = originalOf(before);
    const race = raced ? options.othersBeforeRetryEntryWrite : options.othersBeforeEntryWrite;
    const retitle = !raced && options.seriesTitleBeforeEntryWrite;
    if (race && original === race[0]) overrides.set(original, race[1]);
    if (retitle && original === retitle[0]) master.summary = retitle[1];
    if ((race && original === race[0]) || (retitle && original === retitle[0])) raced = true;
    const entry = instanceById(id);
    const ifMatch = request.headers.get('if-match');
    entryAttempts.push({ original, tag: ifMatch, version: before.etag });
    if (entry && ifMatch !== null && ifMatch !== entry.etag) return 'changed' as const;
    return entry;
  };

  mswServer.use(
    http.get(`${CALENDARS_ROOT}/:calendarId/events/:eventId/instances`, ({ params, request }) => {
      if (params.eventId !== MASTER) return new HttpResponse(null, { status: 404 });
      if (options.failReadBack && seriesChanged) return new HttpResponse(null, { status: 403 });
      const query = new URL(request.url).searchParams;
      let items = instances(query.get('showDeleted') === 'true');
      const originalStart = query.get('originalStart');
      if (originalStart) items = items.filter(entry => Date.parse(originalOf(entry)) === Date.parse(originalStart));
      const timeMin = query.get('timeMin');
      const timeMax = query.get('timeMax');
      if (timeMin) items = items.filter(entry => Date.parse((entry.end as Slot).dateTime) > Date.parse(timeMin));
      if (timeMax) items = items.filter(entry => Date.parse((entry.start as Slot).dateTime) < Date.parse(timeMax));
      return HttpResponse.json({ items: items.map(snapshot) });
    }),
    http.get(`${CALENDARS_ROOT}/:calendarId/events/:eventId`, ({ params }) => {
      const id = String(params.eventId);
      if (id === MASTER) {
        if (seriesChanged) seriesReadsAfterWrite += 1;
        const fail = options.failSeriesReadAfterWrite;
        if (seriesChanged && (fail === true || (fail === 'first' && seriesReadsAfterWrite === 1) || (fail === 'after-race' && raced))) {
          if (options.repliesToSeriesDuringFailedRead) master.attendees = options.repliesToSeriesDuringFailedRead;
          return HttpResponse.json({ error: { code: 404, message: 'Not Found' } }, { status: 404 });
        }
        if (options.repliesToSeriesBeforeSeriesRead && seriesChanged) master.attendees = options.repliesToSeriesBeforeSeriesRead;
        if (options.seriesTitleBeforeSeriesRead && seriesChanged) master.summary = options.seriesTitleBeforeSeriesRead;
        return HttpResponse.json(master);
      }
      if (options.repliesToSeriesBeforeEntryRead && seriesChanged) master.attendees = options.repliesToSeriesBeforeEntryRead;
      if (options.seriesEditBeforeEntryRead && seriesChanged) Object.assign(master, options.seriesEditBeforeEntryRead);
      const fail = options.failEntryReadAfterWrite;
      const entry = instanceById(id);
      if (seriesChanged && entry) entryReads.push(originalOf(entry));
      if (seriesChanged && (fail === true || (fail === 'after-race' && raced))) return HttpResponse.json({ error: { code: 403, message: 'Forbidden' } }, { status: 403 });
      return entry ? HttpResponse.json(snapshot(entry)) : new HttpResponse(null, { status: 404 });
    }),
    http.patch(`${CALENDARS_ROOT}/:calendarId/events/:eventId`, async ({ params, request }) => {
      const id = String(params.eventId);
      const body = await request.json() as { start?: Slot; end?: Slot; summary?: string; description?: string; location?: string; attendees?: Attendee[]; reminders?: Reminders; status?: string; recurrence?: string[] };
      if (id === MASTER) {
        // A new repeat rule for the whole series leaves them behind too.
        if (body.recurrence && JSON.stringify(body.recurrence) !== JSON.stringify(master.recurrence)) {
          overrides = new Map();
          master.recurrence = body.recurrence;
        }
        // Google: a new series time, or a new zone for its repeats, leaves every single-entry change behind.
        if (body.start && (instantOf(body.start) !== Date.parse(master.start.dateTime)
          || (body.start.timeZone !== undefined && body.start.timeZone !== master.start.timeZone))) {
          overrides = new Map();
        }
        if (body.start) master.start = utc(body.start, master.start.timeZone!);
        if (body.end) master.end = utc(body.end, master.end.timeZone!);
        if (body.summary !== undefined) master.summary = body.summary;
        seriesChanged = true;
        for (const [original, override] of options.othersAfterSeriesWrite ?? []) overrides.set(original, override);
        const written = JSON.parse(JSON.stringify({ ...master, htmlLink: 'https://calendar.google.com/event?eid=x' })) as typeof master;
        if (options.repliesToSeriesAfterWrite) master.attendees = options.repliesToSeriesAfterWrite;
        if (options.seriesEditAfterWrite) Object.assign(master, options.seriesEditAfterWrite);
        return HttpResponse.json(written);
      }
      const entry = beforeEntryWrite(id, request);
      if (!entry) return new HttpResponse(null, { status: 404 });
      if (entry === 'changed') return new HttpResponse(null, { status: 412 });
      entryWrites += 1;
      const original = originalOf(entry);
      const change = { ...overrides.get(original) };
      if (body.start) change.start = body.start;
      if (body.end) change.end = body.end;
      if (body.summary !== undefined) change.summary = body.summary;
      if (body.description !== undefined) change.description = body.description;
      if (body.location !== undefined) change.location = body.location;
      if (body.attendees !== undefined) change.attendees = body.attendees;
      if (body.reminders !== undefined) change.reminders = mergePatch(entry.reminders, body.reminders) as Reminders;
      if (body.status === 'cancelled') change.status = 'cancelled';
      overrides.set(original, change);
      return HttpResponse.json({ ...instanceById(id), htmlLink: 'https://calendar.google.com/event?eid=y' });
    }),
    http.delete(`${CALENDARS_ROOT}/:calendarId/events/:eventId`, ({ params, request }) => {
      const entry = beforeEntryWrite(String(params.eventId), request);
      if (!entry) return new HttpResponse(null, { status: 404 });
      if (entry === 'changed') return new HttpResponse(null, { status: 412 });
      entryWrites += 1;
      overrides.set(originalOf(entry), { ...overrides.get(originalOf(entry)), status: 'cancelled' });
      return new HttpResponse(null, { status: 204 });
    }),
  );

  /** What their calendar shows now, by original start: the time each entry is at, its title and any note. */
  const shown = () => Object.fromEntries(instances(false).map(entry => [
    (entry.originalStartTime as Slot).dateTime.slice(0, 10),
    `${(entry.start as Slot).dateTime.slice(11, 16)} ${String(entry.summary)}${entry.description ? ` / ${String(entry.description)}` : ''}`,
  ]));
  /** A change made by hand to the entry whose original start is given. */
  const change = (originalStart: string, override: Override) => overrides.set(originalStart, override);
  /** The entry shown on a date, with every field. */
  const entryOn = (date: string) => instances(false).find(entry => originalOf(entry).startsWith(date));
  /** The times of every entry still on a date. */
  const timesOn = (date: string) => instances(false).filter(entry => originalOf(entry).startsWith(date)).map(entry => (entry.start as Slot).dateTime.slice(11, 16));
  return {
    personChanges, shown, change, entryOn, timesOn, entryWrites: () => entryWrites,
    ifMatches: () => entryAttempts.map(attempt => attempt.tag),
    attemptsOn: (original: string) => entryAttempts.filter(attempt => attempt.original === original),
    readsOn: (original: string) => entryReads.filter(entry => entry === original).length,
    seriesReadsAfterWrite: () => seriesReadsAfterWrite,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('changing a repeating series keeps the person\'s single-entry changes', () => {
  it('keeps them when only the repeat rule changes', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.seriesReadsAfterWrite()).toBe(2);
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (with Priya)',
    });
  });

  it('writes nothing to single entries when the rule given is the one the series already has', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261224T235959Z'],
      summary: 'Tuesday session',
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.entryWrites()).toBe(0);
    expect(response.content[0].text).not.toContain('singleEntryChanges');
  });

  it('moves the series to 10:30 and keeps the entry they moved, the one they deleted and the one they renamed', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '10:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '10:30 Tuesday session (with Priya)',
    });
  });

  it('says which of their single-entry changes it kept, so the reply can tell them', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    const text = response.content[0].text;
    for (const date of ['2026-12-08', '2026-12-15', '2026-12-22']) expect(text).toContain(date);
  });

  it('moving the series to another day says which single-entry changes it could not keep', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-02T09:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-02T10:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    const notKept = response.content[0].text.split('singleEntryChangesNotKept')[1] ?? '';
    for (const date of ['2026-12-08', '2026-12-15', '2026-12-22']) expect(notKept).toContain(date);
    expect(response.content[0].text).not.toContain('singleEntryChangesKept');
  });

  it('changes a series with no single-entry changes exactly as before', async () => {
    const calendar = fakeGoogleSeries();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(Object.values(calendar.shown())).toEqual([
      '10:30 Tuesday session', '10:30 Tuesday session', '10:30 Tuesday session', '10:30 Tuesday session',
    ]);
  });

  it('matches entries by their date in the series\' own zone, not in UTC', async () => {
    // Tuesdays 08:30 in Tokyo are Mondays 23:30 in UTC; moved to 09:30 they are Tuesdays 00:30 in UTC.
    const calendar = fakeGoogleSeries({ start: '2026-11-30T23:30:00Z', end: '2026-12-01T00:00:00Z', timeZone: 'Asia/Tokyo' });
    calendar.change('2026-12-07T23:30:00Z', { status: 'cancelled' });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T09:30:00+09:00', timeZone: 'Asia/Tokyo' }, end: { dateTime: '2026-12-01T10:00:00+09:00', timeZone: 'Asia/Tokyo' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(Object.keys(calendar.shown())).toEqual(['2026-12-01', '2026-12-15', '2026-12-22']);
    expect(response.content[0].text).not.toContain('singleEntryChangesNotKept');
  });

  it('says plainly which changes it could not keep when the entries cannot be read back after the change', async () => {
    const calendar = fakeGoogleSeries({ failReadBack: true });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    const text = response.content[0].text;
    expect(text).toContain('singleEntryChangesNotKept');
    for (const date of ['2026-12-08', '2026-12-15', '2026-12-22']) expect(text).toContain(date);
    expect(text).not.toContain('singleEntryChangesKept');
  });

  it('puts back a note cleared on one entry, and keeps a new series title on an entry whose note alone was edited', async () => {
    const calendar = fakeGoogleSeries({ description: 'Series notes' });
    calendar.change('2026-12-08T09:30:00Z', { description: '' });
    calendar.change('2026-12-15T09:30:00Z', { description: 'Bring the deck' });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      summary: 'Tuesday focus',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '10:30 Tuesday focus / Series notes',
      '2026-12-08': '10:30 Tuesday focus',
      '2026-12-15': '10:30 Tuesday focus / Bring the deck',
      '2026-12-22': '10:30 Tuesday focus / Series notes',
    });
  });

  it('keeps every change and reports it kept when the time given is the series\' time written without an offset', async () => {
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T09:30:00', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T10:00:00', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (with Priya)',
    });
    expect(response.content[0].text).not.toContain('singleEntryChangesNotKept');
    expect(calendar.entryWrites()).toBe(0);
  });

  it('leaves alone an entry it cannot tell apart from the one they deleted, and says so', async () => {
    // A date added to the rule puts a second entry on 8 December at 17:00. They deleted the 09:30 one by hand.
    // The same time written without an offset reads as a change, so the restore runs; Google kept the deletion,
    // and the only entry still on that date is the 17:00 they never deleted, which must stay.
    const calendar = fakeGoogleSeries({ extraStarts: ['2026-12-08T17:00:00Z'] });
    calendar.change('2026-12-08T09:30:00Z', { status: 'cancelled' });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T09:30:00', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T10:00:00', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.timesOn('2026-12-08')).toEqual(['17:00']);
    expect(calendar.entryWrites()).toBe(0);
    const notKept = response.content[0].text.split('singleEntryChangesNotKept')[1] ?? '';
    expect(notKept).toContain('2026-12-08');
    expect(notKept).toContain('more than one entry on that date');
  });

  it('treats a time written without an offset as in its own zone when deciding whether the series moved', async () => {
    // 09:30 in Tokyo is 00:30 UTC: a real move for a series at 09:30 UTC, though the written times look alike.
    // On a machine in UTC, reading the written time as the machine's own would call them the same.
    vi.stubEnv('TZ', 'UTC');
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T09:30:00', timeZone: 'Asia/Tokyo' }, end: { dateTime: '2026-12-01T10:00:00', timeZone: 'Asia/Tokyo' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '00:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '00:30 Tuesday session (with Priya)',
    });
  });

  it('keeps every change when only the zone the series repeats in changes, at the same first moment', async () => {
    // 09:30 London is 18:30 Tokyo in winter; the repeats now follow Tokyo's clock, so Google re-keys them.
    const calendar = fakeGoogleSeries();
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T18:30:00+09:00', timeZone: 'Asia/Tokyo' }, end: { dateTime: '2026-12-01T19:00:00+09:00', timeZone: 'Asia/Tokyo' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (with Priya)',
    });
    expect(response.content[0].text).not.toContain('singleEntryChangesNotKept');
  });

  it('matches entries by their date in the series\' new zone when the change moves it to another zone', async () => {
    // Tuesdays 08:30 in Tokyo become Tuesdays 08:30 in Los Angeles: in Tokyo's clock those fall on Wednesdays.
    const calendar = fakeGoogleSeries({ start: '2026-11-30T23:30:00Z', end: '2026-12-01T00:00:00Z', timeZone: 'Asia/Tokyo' });
    calendar.change('2026-12-07T23:30:00Z', { status: 'cancelled' });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T08:30:00-08:00', timeZone: 'America/Los_Angeles' }, end: { dateTime: '2026-12-01T09:00:00-08:00', timeZone: 'America/Los_Angeles' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(Object.keys(calendar.shown())).toEqual(['2026-12-01', '2026-12-15', '2026-12-22']);
    expect(response.content[0].text).not.toContain('singleEntryChangesNotKept');
  });

  it('keeps a changed place, says which entries\' guest changes it did not carry over, and ignores a guest\'s own reply', async () => {
    const team = [{ email: EMAIL, responseStatus: 'accepted' }, { email: 'guest@example.com', responseStatus: 'needsAction' }];
    const calendar = fakeGoogleSeries({ location: 'Room A', attendees: team });
    calendar.change('2026-12-08T09:30:00Z', { summary: 'Tuesday session (with Priya)', location: 'Room B', attendees: [...team, { email: 'priya@example.com' }] });
    calendar.change('2026-12-15T09:30:00Z', { attendees: [...team, { email: 'sam@example.com', optional: true }] });
    calendar.change('2026-12-22T09:30:00Z', { attendees: [team[0], { email: 'guest@example.com', responseStatus: 'declined' }] });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    const guests = (date: string) => (calendar.entryOn(date)?.attendees as Attendee[]).map(guest => guest.email);
    expect(calendar.entryOn('2026-12-08')).toMatchObject({ summary: 'Tuesday session (with Priya)', location: 'Room B' });
    // Guests are never written back: that would add someone to a meeting without telling them.
    expect(guests('2026-12-08')).not.toContain('priya@example.com');
    expect(guests('2026-12-15')).not.toContain('sam@example.com');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    const untagged = (value: string) => value.replace(/<[^>]+>/g, '');
    const notKept = Object.fromEntries((result.singleEntryChangesNotKept ?? []).map(item => [untagged(item.date), untagged(item.reason)]));
    expect(notKept['2026-12-08']).toContain('attendees');
    expect(notKept['2026-12-15']).toContain('attendees');
    expect(response.content[0].text).not.toContain('2026-12-22');
  });

  it('says a reminder change on one entry was not carried over, and leaves the series\' reminders on it', async () => {
    const calendar = fakeGoogleSeries({ reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] } });
    calendar.change('2026-12-08T09:30:00Z', { reminders: { useDefault: false } });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.entryOn('2026-12-08')?.reminders).toEqual({ useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] });
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    expect(result.singleEntryChangesNotKept).toEqual([expect.objectContaining({ date: expect.stringContaining('2026-12-08'), reason: expect.stringContaining('reminders') })]);
  });

  it('leaves alone an entry someone else changed after the series was edited, and says so', async () => {
    const calendar = fakeGoogleSeries({
      othersAfterSeriesWrite: [
        ['2026-12-08T09:30:00Z', { start: { dateTime: '2026-12-08T14:00:00Z' }, end: { dateTime: '2026-12-08T14:30:00Z' } }],
        ['2026-12-15T09:30:00Z', { description: 'Agenda in the shared folder' }],
        ['2026-12-22T09:30:00Z', { summary: 'Tuesday session (room B)' }],
      ],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '14:00 Tuesday session',
      '2026-12-15': '09:30 Tuesday session / Agenda in the shared folder',
      '2026-12-22': '09:30 Tuesday session (room B)',
    });
    expect(calendar.entryWrites()).toBe(0);
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    const notKept = (result.singleEntryChangesNotKept ?? []).map(item => `${item.date} ${item.reason}`).join('\n');
    for (const date of ['2026-12-08', '2026-12-15', '2026-12-22']) expect(notKept).toContain(date);
    expect(notKept).toContain('changed by someone else');
  });

  it.each([
    ['it was marked tentative', { status: 'tentative' }],
  ] as Array<[string, Override]>)('does not delete again an entry the rule brought back if, since, %s', async (_, since) => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      othersAfterSeriesWrite: [['2026-12-15T09:30:00Z', since]],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    // The moved and the renamed entries are put back; the one brought back is left as it now is.
    expect(calendar.entryWrites()).toBe(2);
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-15': '09:30 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (with Priya)',
    });
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).not.toContain('2026-12-15');
    expect(result.singleEntryChangesNotKept).toEqual([
      expect.objectContaining({ date: expect.stringContaining('2026-12-15'), reason: expect.stringContaining('changed by someone else') }),
    ]);
  });

  it('deletes again the entry the rule brought back when a guest has since answered that entry alone, as 0.5.14 did', async () => {
    // The organizer had cancelled that date: a guest's answer to it after it came back does not keep it.
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      othersAfterSeriesWrite: [['2026-12-15T09:30:00Z', { attendees: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }] }]],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when a guest has since answered for the whole series', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      repliesToSeriesAfterWrite: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.entryWrites()).toBe(3);
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (with Priya)',
    });
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(result.singleEntryChangesNotKept ?? []).toEqual([]);
  });

  it('deletes again, as before, the entry the rule brought back when the series cannot be read again', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      repliesToSeriesAfterWrite: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      failSeriesReadAfterWrite: true,
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }> };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when a guest answers for the whole series while it cannot be read', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      repliesToSeriesDuringFailedRead: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      failSeriesReadAfterWrite: true,
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when a guest answers for the whole series just before it is read again', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      repliesToSeriesBeforeSeriesRead: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when a guest answers for the whole series just before that entry is read again', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      repliesToSeriesBeforeEntryRead: [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when someone edits the whole series just before that entry is read again', async () => {
    const calendar = fakeGoogleSeries({ seriesEditBeforeEntryRead: { location: 'Room 4' } });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('deletes again the entry the rule brought back when someone makes the whole series longer just before that entry is read again', async () => {
    const calendar = fakeGoogleSeries({ seriesEditBeforeEntryRead: { end: { dateTime: '2026-12-01T10:15:00Z', timeZone: 'Europe/London' } } });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: unknown[] };
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('puts their own title back on an entry when someone renames the whole series just after the time change', async () => {
    const calendar = fakeGoogleSeries({ seriesEditAfterWrite: { summary: 'Weekly session' } });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '10:30 Weekly session',
      '2026-12-08': '11:00 Weekly session',
      '2026-12-22': '10:30 Tuesday session (with Priya)',
    });
  });

  it('moves an entry back to their time but keeps a title someone else gave that entry just after the time change, and says so', async () => {
    const calendar = fakeGoogleSeries({ othersAfterSeriesWrite: [['2026-12-08T10:30:00Z', { summary: 'Budget sign-off' }]] });
    calendar.change('2026-12-08T09:30:00Z', { start: { dateTime: '2026-12-08T13:00:00Z' }, end: { dateTime: '2026-12-08T13:30:00Z' }, summary: 'Budget review' });
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()['2026-12-08']).toBe('13:00 Budget sign-off');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-08');
    expect(result.singleEntryChangesNotKept).toEqual([
      expect.objectContaining({ date: expect.stringContaining('2026-12-08'), reason: expect.stringMatching(/summary.*differed from the series/) }),
    ]);
  });

  it('moves an entry back to their time when someone makes the whole series longer just after the time change', async () => {
    const calendar = fakeGoogleSeries({ seriesEditAfterWrite: { end: { dateTime: '2026-12-01T11:15:00Z', timeZone: 'Europe/London' } } });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      new_times: [{ start: { dateTime: '2026-12-01T10:30:00Z', timeZone: 'Europe/London' }, end: { dateTime: '2026-12-01T11:00:00Z', timeZone: 'Europe/London' } }],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()['2026-12-08']).toBe('11:00 Tuesday session');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: unknown[] };
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-08');
  });

  it('deletes again, as listed, the entry the rule brought back when neither it nor the series can be read again', async () => {
    const calendar = fakeGoogleSeries({ failSeriesReadAfterWrite: true, failEntryReadAfterWrite: true });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    // The delete still names the version of the entry as listed.
    expect(calendar.ifMatches().every(tag => typeof tag === 'string' && tag.length > 2)).toBe(true);
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }> };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
  });

  it('still puts their title back when a guest answers that entry just before it is written, and keeps the answer', async () => {
    const replied = [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }];
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      othersBeforeEntryWrite: ['2026-12-22T09:30:00Z', { attendees: replied }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()['2026-12-22']).toBe('09:30 Tuesday session (with Priya)');
    expect(calendar.entryOn('2026-12-22')?.attendees).toEqual(replied);
    expect(calendar.ifMatches().every(tag => typeof tag === 'string' && tag.length > 2)).toBe(true);
    expect(response.content[0].text).not.toContain('singleEntryChangesNotKept');
  });

  it('still cancels again the date the person had cancelled when a guest answers it just before the delete', async () => {
    const replied = [{ email: 'ana@example.com', responseStatus: 'accepted' }, { email: 'ben@example.com', responseStatus: 'needsAction' }];
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'ben@example.com', responseStatus: 'needsAction' }],
      othersBeforeEntryWrite: ['2026-12-15T09:30:00Z', { attendees: replied }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    expect(calendar.ifMatches().every(value => typeof value === 'string')).toBe(true);
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-15');
  });

  it('leaves the date the person had cancelled when someone renames it just before the delete, even if the series cannot be read again', async () => {
    const calendar = fakeGoogleSeries({
      failSeriesReadAfterWrite: true,
      othersBeforeEntryWrite: ['2026-12-15T09:30:00Z', { summary: 'Tuesday session (moved room)' }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()['2026-12-15']).toBe('09:30 Tuesday session (moved room)');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).not.toContain('2026-12-15');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).toContain('2026-12-15');
  });

  it('still cancels again the date the person had cancelled when someone renames the whole series just before the delete', async () => {
    const calendar = fakeGoogleSeries({
      seriesTitleBeforeEntryWrite: ['2026-12-15T09:30:00Z', 'Tuesday workshop'],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    const kept = (result.singleEntryChangesKept ?? []).map(item => item.date).join('\n');
    const notKept = JSON.stringify(result.singleEntryChangesNotKept ?? []);
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    expect(calendar.shown()['2026-12-01']).toBe('09:30 Tuesday workshop');
    expect(kept).toContain('2026-12-15');
    expect(notKept).not.toContain('2026-12-15');
  });

  it('leaves the date the person had cancelled when someone invites a guest to it just before the delete, even if the series cannot be read again', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }],
      failSeriesReadAfterWrite: 'after-race',
      othersBeforeEntryWrite: ['2026-12-15T09:30:00Z', { attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }, { email: 'cat@example.com', responseStatus: 'needsAction' }] }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    const kept = (result.singleEntryChangesKept ?? []).map(item => item.date).join('\n');
    const notKept = JSON.stringify(result.singleEntryChangesNotKept ?? []);
    expect(calendar.shown()).toHaveProperty('2026-12-15');
    expect(kept).not.toContain('2026-12-15');
    expect(notKept).toContain('2026-12-15');
  });

  it('still cancels again the date the person had cancelled when a guest answers it just before the delete and the series cannot be read again', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [{ email: 'ana@example.com', responseStatus: 'needsAction' }],
      failSeriesReadAfterWrite: true,
      othersBeforeEntryWrite: ['2026-12-15T09:30:00Z', { attendees: [{ email: 'ana@example.com', responseStatus: 'accepted' }] }],
    });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    const kept = (result.singleEntryChangesKept ?? []).map(item => item.date).join('\n');
    const notKept = JSON.stringify(result.singleEntryChangesNotKept ?? []);
    expect(calendar.shown()).not.toHaveProperty('2026-12-15');
    expect(kept).toContain('2026-12-15');
    expect(notKept).not.toContain('2026-12-15');
  });

  const revived = '2026-12-15T09:30:00Z';
  const renamed = '2026-12-22T09:30:00Z';
  const desiredTitle = 'Tuesday session (with Priya)';
  const updatedAgenda = 'Updated agenda';
  const guest = { email: 'ana@example.com', responseStatus: 'needsAction' };
  const confirmed = { ...guest, responseStatus: 'accepted' };
  const longer = { end: { dateTime: '2026-12-01T10:15:00Z', timeZone: 'Europe/London' } };
  async function changeRule() {
    const call = await loadServer();
    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });
    expect(response.isError).toBeFalsy();
    const result = JSON.parse(response.content[0].text) as {
      singleEntryChangesKept?: Array<{ date: string }>;
      singleEntryChangesNotKept?: Array<{ date: string; reason: string }>;
    };
    return {
      kept: (result.singleEntryChangesKept ?? []).map(item => item.date).join('\n'),
      notKept: (result.singleEntryChangesNotKept ?? []).map(item => `${item.date} ${item.reason}`).join('\n'),
    };
  }

  it('uses the parent read after the occurrence to explain inheritance when the first parent read fails', async () => {
    const calendar = fakeGoogleSeries({ failSeriesReadAfterWrite: 'first', seriesEditBeforeEntryRead: longer });
    calendar.change(revived, { status: 'cancelled' });

    const { kept, notKept } = await changeRule();

    expect(calendar.seriesReadsAfterWrite()).toBe(2);
    expect(calendar.entryOn('2026-12-15')).toBeUndefined();
    const attempts = calendar.attemptsOn(revived);
    expect(attempts.map(({ tag }) => tag)).toEqual([attempts[0]?.version]);
    expect(kept).toContain('2026-12-15');
    expect(notKept).not.toContain('2026-12-15');
  });

  it.each([
    ['new guest', { attendees: [guest, { email: 'cat@example.com' }] }, { failSeriesReadAfterWrite: true }, 'could not confirm'],
    ['title from the older series snapshot', { summary: 'Tuesday session' }, { seriesEditAfterWrite: { summary: 'Tuesday workshop' } }, 'changed by someone else'],
  ] satisfies Array<[string, Override, NonNullable<Parameters<typeof fakeGoogleSeries>[0]>, string]>)(
    'leaves an occurrence with a %s in place before the first DELETE', async (_, edit, options, reason) => {
      const calendar = fakeGoogleSeries({ ...options, attendees: [guest], othersAfterSeriesWrite: [[revived, edit]] });
      calendar.personChanges();

      const { kept, notKept } = await changeRule();

      expect(calendar.entryOn('2026-12-15')).toMatchObject(edit);
      expect(calendar.attemptsOn(revived)).toEqual([]);
      expect(kept).not.toContain('2026-12-15');
      expect(notKept.split('\n').find(line => line.includes('2026-12-15'))).toContain(reason);
    },
  );

  it('uses the judged duration after an RSVP races with DELETE and the parent can no longer be read', async () => {
    const calendar = fakeGoogleSeries({
      attendees: [guest],
      seriesEditBeforeEntryRead: longer,
      failSeriesReadAfterWrite: 'after-race',
      othersBeforeEntryWrite: [revived, { attendees: [confirmed] }],
    });
    calendar.personChanges();

    const { kept, notKept } = await changeRule();

    const attempts = calendar.attemptsOn(revived);
    expect(attempts).toHaveLength(2);
    expect(attempts.map(({ tag }) => tag)).toEqual(attempts.map(({ version }) => version));
    expect(new Set(attempts.map(({ tag }) => tag)).size).toBe(2);
    expect(calendar.entryOn('2026-12-15')).toBeUndefined();
    expect(kept).toContain('2026-12-15');
    expect(notKept).not.toContain('2026-12-15');
  });

  it.each([
    ['DELETE without a tag', revived, { omitEntryTag: { original: revived } }, 0, 'version tag'],
    ['PATCH without a tag', renamed, { omitEntryTag: { original: renamed } }, 0, 'version tag'],
    ['DELETE retry without a tag', revived, { omitEntryTag: { original: revived, afterRace: true } }, 1, 'version tag'],
    ['PATCH retry without a tag', renamed, { omitEntryTag: { original: renamed, afterRace: true } }, 1, 'version tag'],
    ['DELETE retry without an occurrence read', revived, { failEntryReadAfterWrite: 'after-race' }, 1, 'could not be read again'],
  ] as const)('stops a %s', async (_, original, options, attempts, reason) => {
    const calendar = fakeGoogleSeries({
      ...options,
      attendees: [guest],
      othersBeforeEntryWrite: [original, { attendees: [confirmed] }],
    });
    calendar.personChanges();

    const { kept, notKept } = await changeRule();

    const date = original.slice(0, 10);
    expect(calendar.entryOn(date)).toMatchObject({ summary: 'Tuesday session', attendees: [attempts ? confirmed : guest] });
    expect(calendar.attemptsOn(original)).toHaveLength(attempts);
    expect(kept).not.toContain(date);
    expect(notKept).toContain(date);
    expect(notKept).toContain(reason);
  });

  it('counts an explicitly cancelled date without a version tag as kept without writing it', async () => {
    const calendar = fakeGoogleSeries({
      omitEntryTag: { original: revived },
      othersAfterSeriesWrite: [[revived, { status: 'cancelled' }]],
    });
    calendar.personChanges();

    const { kept, notKept } = await changeRule();

    expect(calendar.attemptsOn(revived)).toEqual([]);
    expect(kept).toContain('2026-12-15');
    expect(notKept).not.toContain('2026-12-15');
  });

  it('stops restoring a cancellation after a second version conflict', async () => {
    const secondReply = { ...guest, responseStatus: 'tentative' };
    const calendar = fakeGoogleSeries({
      attendees: [guest],
      othersBeforeEntryWrite: [revived, { attendees: [confirmed] }],
      othersBeforeRetryEntryWrite: [revived, { attendees: [secondReply] }],
    });
    calendar.personChanges();

    const { kept, notKept } = await changeRule();

    expect(calendar.attemptsOn(revived)).toHaveLength(2);
    expect(calendar.entryOn('2026-12-15')?.attendees).toEqual([secondReply]);
    expect(kept).not.toContain('2026-12-15');
    expect(notKept).toMatch(/2026-12-15.*could not confirm cancellation because the entry’s version changed again/);
    expect(notKept).not.toContain('someone else');
  });

  it.each([
    ['parent', { seriesEditAfterWrite: { attendeesOmitted: true } }, 0],
    ['revived entry', { othersAfterSeriesWrite: [[revived, { attendeesOmitted: true }]] }, 0],
    ['retry entry', { othersBeforeEntryWrite: [revived, { attendees: [confirmed], attendeesOmitted: true }] }, 1],
  ] satisfies Array<[string, NonNullable<Parameters<typeof fakeGoogleSeries>[0]>, number]>)(
    'reports an unconfirmed cancellation when the %s omits attendees', async (_, options, attempts) => {
      const calendar = fakeGoogleSeries({ attendees: [guest], ...options });
      calendar.change(revived, { status: 'cancelled' });

      const { kept, notKept } = await changeRule();
      expect(calendar.attemptsOn(revived)).toHaveLength(attempts);
      expect(calendar.entryOn('2026-12-15')).toBeDefined();
      expect(kept).not.toContain('2026-12-15');
      expect(notKept).toMatch(/2026-12-15.*could not confirm/);
    },
  );

  it.each([
    ['restores an inherited title', undefined, desiredTitle],
    ['preserves a distinct title', 'Tuesday session', 'Tuesday session'],
  ])('%s after a rename between listing and reading the parent', async (_, override, expected) => {
    const calendar = fakeGoogleSeries({
      seriesTitleBeforeSeriesRead: 'Tuesday workshop',
      othersAfterSeriesWrite: override ? [[renamed, { summary: override }]] : [],
    });
    calendar.change(renamed, { summary: desiredTitle });

    const { kept, notKept } = await changeRule();
    expect(calendar.readsOn(renamed)).toBe(1);
    const attempts = calendar.attemptsOn(renamed);
    expect(calendar.entryOn('2026-12-22')?.summary).toBe(expected);
    expect(calendar.entryOn('2026-12-01')?.summary).toBe('Tuesday workshop');
    if (override) {
      expect(attempts).toEqual([]);
      expect(kept).not.toContain('2026-12-22');
      expect(notKept).toMatch(/2026-12-22.*summary.*differed from the series/);
    } else {
      expect(attempts).toHaveLength(1);
      expect(attempts[0].tag).toBe(attempts[0].version);
      expect(kept).toContain('2026-12-22');
      expect(notKept).not.toContain('2026-12-22');
    }
  });

  it('uses one fresh series read for initial PATCHes and preserves a title equal to the old series title', async () => {
    const calendar = fakeGoogleSeries({
      seriesEditAfterWrite: { summary: 'Tuesday workshop' },
      othersAfterSeriesWrite: [[renamed, { summary: 'Tuesday session' }]],
    });
    calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });
    calendar.change(revived, { location: 'Room 3' });

    const { kept, notKept } = await changeRule();
    expect(calendar.seriesReadsAfterWrite()).toBe(1);
    expect(calendar.readsOn(renamed)).toBe(1);
    expect(calendar.readsOn(revived)).toBe(0);
    expect(calendar.attemptsOn(renamed)).toHaveLength(1);
    expect(calendar.entryOn('2026-12-22')).toMatchObject({ summary: 'Tuesday session', location: 'Room 2' });
    expect(calendar.entryOn('2026-12-15')?.location).toBe('Room 3');
    expect(kept).toContain('2026-12-22');
    expect(notKept).toMatch(/2026-12-22.*summary.*differed from the series/);
  });

  it('leaves a disputed title unconfirmed if its refresh fails and still restores an independent field', async () => {
    const calendar = fakeGoogleSeries({
      seriesEditAfterWrite: { summary: 'Tuesday workshop' },
      othersAfterSeriesWrite: [[renamed, { summary: 'Tuesday session' }]],
      failEntryReadAfterWrite: true,
    });
    calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });

    const { kept, notKept } = await changeRule();
    expect(calendar.readsOn(renamed)).toBe(1);
    expect(calendar.attemptsOn(renamed)).toHaveLength(1);
    expect(calendar.entryOn('2026-12-22')).toMatchObject({ summary: 'Tuesday session', location: 'Room 2' });
    expect(kept).toContain('2026-12-22');
    expect(notKept).toMatch(/2026-12-22.*could not confirm whether summary/);
  });

  it('skips the series read when the listed PATCH fields are already at their intended values', async () => {
    const edit = { summary: desiredTitle };
    const calendar = fakeGoogleSeries({ othersAfterSeriesWrite: [[renamed, edit]] });
    calendar.change(renamed, edit);

    const { kept, notKept } = await changeRule();
    expect(calendar.seriesReadsAfterWrite()).toBe(0);
    expect(calendar.readsOn(renamed)).toBe(0);
    expect(calendar.attemptsOn(renamed)).toEqual([]);
    expect(kept).toContain('2026-12-22');
    expect(notKept).not.toContain('2026-12-22');
  });

  it.each([
    ['explains an inherited title and preserves a distinct location', { location: 'Room 4' }, false, { summary: desiredTitle, location: 'Room 4' }, 'location'],
    ['preserves a title equal to the listing', { summary: 'Tuesday session' }, false, { summary: 'Tuesday session', location: 'Room 2' }, 'summary'],
    ['uses the judged entry when the series read fails', { summary: 'Tuesday session', location: 'Room 4' }, 'after-race', { summary: desiredTitle, location: 'Room 4' }, 'location'],
  ] satisfies Array<[string, Override, false | 'after-race', Override, string]>)(
    '%s on PATCH retry after a series rename', async (_, edit, failSeriesReadAfterWrite, expected, field) => {
      const calendar = fakeGoogleSeries({
        seriesTitleBeforeEntryWrite: [renamed, 'Tuesday workshop'],
        othersBeforeEntryWrite: [renamed, edit],
        failSeriesReadAfterWrite,
      });
      calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });

      const { kept, notKept } = await changeRule();
      const attempts = calendar.attemptsOn(renamed);
      expect(attempts).toHaveLength(2);
      expect(attempts.map(({ tag }) => tag)).toEqual(attempts.map(({ version }) => version));
      expect(new Set(attempts.map(({ tag }) => tag)).size).toBe(2);
      expect(calendar.entryOn('2026-12-22')).toMatchObject(expected);
      expect(calendar.entryOn('2026-12-01')?.summary).toBe('Tuesday workshop');
      expect(kept).toContain('2026-12-22');
      expect(notKept).toContain(failSeriesReadAfterWrite ? `could not confirm whether ${field}` : `${field} on that entry differed from the series`);
    },
  );

  it('reports a previously observed title that disappeared without adding it to the retry write', async () => {
    const calendar = fakeGoogleSeries({
      othersAfterSeriesWrite: [[renamed, { summary: desiredTitle }]],
      othersBeforeEntryWrite: [renamed, { attendees: [confirmed] }],
    });
    calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });

    const { kept, notKept } = await changeRule();
    expect(calendar.readsOn(renamed)).toBe(1);
    expect(calendar.attemptsOn(renamed)).toHaveLength(2);
    expect(calendar.entryOn('2026-12-22')).toMatchObject({ summary: 'Tuesday session', location: 'Room 2', attendees: [confirmed] });
    expect(kept).toContain('2026-12-22');
    expect(notKept).toMatch(/2026-12-22.*summary was no longer in place/);
  });

  it('uses retry evidence that a previously skipped title is already in place', async () => {
    const calendar = fakeGoogleSeries({
      othersAfterSeriesWrite: [[renamed, { summary: 'Tuesday workshop' }]],
      othersBeforeEntryWrite: [renamed, { summary: desiredTitle, location: 'Room 4' }],
    });
    calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });

    const { kept, notKept } = await changeRule();
    expect(calendar.readsOn(renamed)).toBe(2);
    expect(calendar.attemptsOn(renamed)).toHaveLength(1);
    expect(calendar.entryOn('2026-12-22')).toMatchObject({ summary: desiredTitle, location: 'Room 4' });
    expect(kept).toContain('2026-12-22');
    expect(notKept).toMatch(/2026-12-22.*location.*differed from the series/);
    expect(notKept).not.toContain('summary');
  });

  it('reports a cancellation during PATCH retry for the whole date, superseding an observed title', async () => {
    const calendar = fakeGoogleSeries({
      othersAfterSeriesWrite: [[renamed, { summary: desiredTitle }]],
      othersBeforeEntryWrite: [renamed, { status: 'cancelled' }],
    });
    calendar.change(renamed, { summary: desiredTitle, location: 'Room 2' });

    const { kept, notKept } = await changeRule();
    expect(calendar.readsOn(renamed)).toBe(1);
    expect(calendar.attemptsOn(renamed)).toHaveLength(1);
    expect(calendar.entryOn('2026-12-22')).toBeUndefined();
    expect(kept).not.toContain('2026-12-22');
    expect(notKept).toMatch(/^.*2026-12-22.*the entry was cancelled before restoration could finish.*$/);
  });

  it.each([
    ['missing initial tag', { omitEntryTag: { original: renamed } }, 0, 'version tag'],
    ['failed retry read', { failEntryReadAfterWrite: 'after-race' }, 1, 'could not be read again'],
    ['missing retry tag', { omitEntryTag: { original: renamed, afterRace: true } }, 1, 'version tag'],
    ['second version conflict', { othersBeforeRetryEntryWrite: [renamed, { summary: desiredTitle, description: updatedAgenda, location: 'Room 4' }] }, 2, 'version changed again'],
  ] satisfies Array<[string, NonNullable<Parameters<typeof fakeGoogleSeries>[0]>, number, string]>)(
    'reports mixed field outcomes after a %s on PATCH', async (_, options, attempts, reason) => {
      const calendar = fakeGoogleSeries({
        ...options,
        othersAfterSeriesWrite: [[renamed, { description: updatedAgenda, ...(attempts < 2 && { summary: desiredTitle }) }]],
        othersBeforeEntryWrite: [renamed, { summary: desiredTitle, description: updatedAgenda, attendees: [confirmed] }],
      });
      calendar.change(renamed, { summary: desiredTitle, location: 'Room 2', description: 'Original agenda' });

      const { kept, notKept } = await changeRule();
      expect(calendar.attemptsOn(renamed)).toHaveLength(attempts);
      expect(calendar.entryOn('2026-12-22')).toMatchObject({ summary: desiredTitle, description: updatedAgenda });
      expect(calendar.entryOn('2026-12-22')?.location).toBe(attempts === 2 ? 'Room 4' : undefined);
      expect(kept).toContain('2026-12-22');
      expect(notKept).toMatch(/2026-12-22.*description.*differed from the series/);
      expect(notKept).toMatch(/2026-12-22.*could not confirm restoration of location/);
      expect(notKept).toContain(reason);
      expect(notKept).not.toMatch(/summary|someone else/);
    },
  );

  it('counts a title as put back when someone else gives that entry the same title just before it is written', async () => {
    const calendar = fakeGoogleSeries({ othersBeforeEntryWrite: ['2026-12-22T09:30:00Z', { summary: 'Tuesday session (with Priya)' }] });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()['2026-12-22']).toBe('09:30 Tuesday session (with Priya)');
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesKept?: Array<{ date: string }>; singleEntryChangesNotKept?: unknown[] };
    expect((result.singleEntryChangesKept ?? []).map(item => item.date).join('\n')).toContain('2026-12-22');
    expect(JSON.stringify(result.singleEntryChangesNotKept ?? [])).not.toContain('2026-12-22');
  });

  it('puts an entry back only if no one changes it in the meantime', async () => {
    const calendar = fakeGoogleSeries({ othersBeforeEntryWrite: ['2026-12-22T09:30:00Z', { summary: 'Tuesday session (room B)' }] });
    calendar.personChanges();
    const call = await loadServer();

    const response = await call('manage_workspace_calendar_event', {
      event_id: MASTER,
      action: 'update_time',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261224T235959Z'],
    });

    expect(response.isError).toBeFalsy();
    expect(calendar.shown()).toEqual({
      '2026-12-01': '09:30 Tuesday session',
      '2026-12-08': '11:00 Tuesday session',
      '2026-12-22': '09:30 Tuesday session (room B)',
    });
    // Every write to a single entry names the version it read.
    expect(calendar.ifMatches().length).toBeGreaterThan(0);
    expect(calendar.ifMatches().every(tag => typeof tag === 'string' && tag.length > 2)).toBe(true);
    const result = JSON.parse(response.content[0].text) as { singleEntryChangesNotKept?: Array<{ date: string; reason: string }> };
    expect(result.singleEntryChangesNotKept).toEqual([
      expect.objectContaining({ date: expect.stringContaining('2026-12-22'), reason: expect.stringMatching(/summary.*differed from the series/) }),
    ]);
  });
});
