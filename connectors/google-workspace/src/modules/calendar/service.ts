import { isGoogleRecoveryExhausted, isShortWindowRateLimit, markMayHaveWritten, mayHaveWritten, noteFilesLeftInDrive, preserveGoogleRetryDecision, requestMayHaveRun } from '../../utils/google-retry.js';
import logger from '../../utils/logger.js';
import { google, calendar_v3 } from 'googleapis';
import { getAccountManager } from '../accounts/index.js';
import {
  GetEventsParams,
  CreateEventParams,
  EventResponse,
  CreateEventResponse,
  CalendarError,
  ManageEventParams,
  ManageEventResponse,
  CalendarAttachmentReference,
  CalendarListItem
} from './types.js';
import { DriveService } from '../drive/service.js';
import { AccountError } from '../accounts/types.js';
import { isGoogleAuthFailure } from '../accounts/unauthorized.js';
import { extractHttpStatus, isPassthroughGoogleError } from '../../utils/apiError.js';
import { wrapUntrustedContent } from '../../utils/untrusted-controls.js';

type CalendarEvent = calendar_v3.Schema$Event;
type GoogleEventAttachment = calendar_v3.Schema$EventAttachment;
type CreateEventAttachment = NonNullable<CreateEventParams['attachments']>[number];

function toAttachmentReferences(attachments: GoogleEventAttachment[] | undefined): CalendarAttachmentReference[] | undefined {
  const references = (attachments ?? [])
    .filter(attachment => attachment.fileId || attachment.fileUrl)
    .map(attachment => ({
      name: attachment.title || 'untitled',
      ...(attachment.fileId ? { fileId: attachment.fileId } : {}),
      ...(attachment.fileUrl ? { fileUrl: attachment.fileUrl } : {}),
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    }));
  return references.length > 0 ? references : undefined;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const data = error && typeof error === 'object' && 'data' in error
    ? (error as { data?: unknown }).data
    : undefined;
  const details = data && typeof data === 'object' && 'details' in data
    ? (data as { details?: unknown }).details
    : undefined;
  return typeof details === 'string'
    ? `${message}: ${wrapUntrustedContent(details, 'google-workspace:calendar:attachment-error')}`
    : message;
}

/**
 * Google Calendar Service Implementation
 */
/**
 * Calendar and event ids become URL path segments. Percent-encoding does not neutralise
 * dot-only segments, so "." or ".." would make the request target the parent resource
 * (e.g. the calendar itself instead of one event). Refuse them before any request.
 */
function assertPathId(value: string, label: string): string {
  if (value === '.' || value === '..') {
    throw new CalendarError(`Invalid ${label}`, 'INVALID_REQUEST', `${label} cannot be "${value}"`);
  }
  return value;
}

type EventSlot = { date?: string | null; dateTime?: string | null; timeZone?: string | null };
type SeriesEvent = { recurrence?: string[] | null; start?: EventSlot | null };
type OccurrenceEvent = { start?: EventSlot | null; originalStartTime?: EventSlot | null };

const EXPLICIT_OFFSET = /(Z|[+-]\d{2}:\d{2})$/;

/**
 * An event time as an exact, comparable value: `D:YYYY-MM-DD` for an all-day date, or
 * `T:<epoch ms>` for a date-time that carries its own offset. Null for anything else
 * (e.g. an offset-less date-time that relies on a separate timeZone), so nothing is guessed.
 */
function exactSlot(slot: EventSlot | null | undefined): string | null {
  if (slot?.date && !slot.dateTime && /^\d{4}-\d{2}-\d{2}$/.test(slot.date)) return `D:${slot.date}`;
  if (slot?.dateTime && EXPLICIT_OFFSET.test(slot.dateTime)) {
    const ms = Date.parse(slot.dateTime);
    if (!Number.isNaN(ms)) return `T:${ms}`;
  }
  return null;
}

/**
 * RRULE UNTIL just before an exact slot: an all-day slot gets the previous date (UTC date
 * maths), a timed slot gets the UTC date-time one second earlier.
 */
function untilBefore(slot: string): string {
  if (slot.startsWith('T:')) {
    return new Date(Number(slot.slice(2)) - 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  }
  const [y, m, d] = slot.slice(2).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10).replace(/-/g, '');
}

const THIS_AND_FOLLOWING_HELP =
  'Deleting "this and following" works only on a plain repeating event: one repeat rule, no extra one-off dates, ' +
  'the chosen occurrence not moved, and times Google gives with an exact offset. ' +
  'Instead, delete the occurrences one by one, or delete the whole series and recreate the part to keep.';

const refuseThisAndFollowing = (reason: string) =>
  new CalendarError('Cannot delete this and following here', 'INVALID_REQUEST', `${reason} ${THIS_AND_FOLLOWING_HELP}`);

/**
 * What "this and following" does, decided only for the case it can prove; anything else is
 * refused, because a refused delete loses nothing and a wrong one loses meetings.
 * - The series must be one RRULE plus optional EXDATE lines (no RDATE, EXRULE, second RRULE or
 *   folded line),
 *   so the series' start is its first occurrence and every occurrence comes from that rule.
 * - Given the series itself (no occurrence), or its first occurrence: the whole series goes.
 * - Given a later occurrence that has not been moved, with exact times: the rule gets an UNTIL
 *   just before it. An existing UNTIL of the same form that is earlier stays (never lengthen);
 *   a COUNT is replaced, since the occurrence comes from the rule and the count reaches it.
 */
function planThisAndFollowing(
  series: SeriesEvent,
  occurrence?: OccurrenceEvent
): { kind: 'whole-series' } | { kind: 'cut'; recurrence: string[] } {
  const rules = series.recurrence ?? [];
  const rrules = rules.filter(rule => /^RRULE:/i.test(rule));
  if (rrules.length !== 1 || rules.some(rule => !/^(RRULE|EXDATE)[:;]/i.test(rule) || /[\r\n]/.test(rule))) {
    throw refuseThisAndFollowing('This series has extra dates or more than one repeat rule.');
  }
  if (!occurrence) return { kind: 'whole-series' };

  const original = exactSlot(occurrence.originalStartTime);
  const first = exactSlot(series.start);
  if (!original || !first || original[0] !== first[0]) {
    throw refuseThisAndFollowing('The times of this occurrence or series could not be read exactly.');
  }
  if (exactSlot(occurrence.start) !== original) throw refuseThisAndFollowing('The chosen occurrence has been moved.');

  const order = original[0] === 'D' ? original.localeCompare(first) : Number(original.slice(2)) - Number(first.slice(2));
  if (order === 0) return { kind: 'whole-series' };
  if (order < 0) throw refuseThisAndFollowing('The chosen occurrence is before the start of its series.');

  const until = untilBefore(original);
  const recurrence = rules.map(rule => {
    if (!/^RRULE:/i.test(rule)) return rule;
    const parts = rule.slice('RRULE:'.length).split(';').filter(Boolean);
    const existing = parts.find(part => /^UNTIL=/i.test(part))?.slice('UNTIL='.length);
    let end = until;
    if (existing !== undefined) {
      const sameForm = existing.length === until.length && existing.endsWith('Z') === until.endsWith('Z');
      if (!sameForm) throw refuseThisAndFollowing('The series end date is in a form that cannot be compared exactly.');
      if (existing < until) end = existing;
    }
    return `RRULE:${[...parts.filter(part => !/^(UNTIL|COUNT)=/i.test(part)), `UNTIL=${end}`].join(';')}`;
  });
  return { kind: 'cut', recurrence };
}

/** A change the person made to one entry of a repeating series: deleted, moved, or any of its details edited. */
type SingleChange = { date: string; entry: CalendarEvent; deleted: boolean; moved: boolean; edited: string[]; alone: boolean };
type SingleChangeOutcome = { date: string; change: string; reason?: string };

const hasOffset = (dateTime: string) => /(Z|[+-]\d\d:?\d\d)$/i.test(dateTime);
/** The date an entry falls on in the series' own time zone, whatever zone Google wrote its time in. */
const dayOf = (slot: calendar_v3.Schema$EventDateTime | undefined, timeZone: string | undefined) => {
  if (slot?.date) return slot.date;
  if (!slot?.dateTime) return undefined;
  if (!hasOffset(slot.dateTime) || !timeZone) return slot.dateTime.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(slot.dateTime));
};
/** True only when both are surely the same moment: a time without an offset is compared as written, zone included. */
const sameInstant = (a?: calendar_v3.Schema$EventDateTime, b?: calendar_v3.Schema$EventDateTime) => {
  if (a?.date || b?.date) return a?.date === b?.date;
  if (!a?.dateTime || !b?.dateTime) return false;
  if (hasOffset(a.dateTime) && hasOffset(b.dateTime)) return Date.parse(a.dateTime) === Date.parse(b.dateTime);
  return a.dateTime === b.dateTime && (a.timeZone ?? '') === (b.timeZone ?? '');
};
/** Fields Google sets on each entry itself, or that can't be edited on one entry: never compared or written back. */
const PER_ENTRY = new Set(['kind', 'etag', 'id', 'status', 'htmlLink', 'created', 'updated', 'iCalUID', 'sequence', 'recurringEventId',
  'originalStartTime', 'start', 'end', 'recurrence', 'creator', 'organizer', 'eventType', 'hangoutLink', 'privateCopy', 'locked', 'attendeesOmitted']);
/** Plain text details, written back on a single entry; Google leaves a cleared one out, so a clear is written as an empty value. */
const TEXT_FIELDS = new Set(['summary', 'description', 'location']);
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${key}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`
  : JSON.stringify(value ?? null);
/** A field's value as an edit would change it: guests by who is invited, since each guest's reply to one entry is theirs. */
const comparable = (field: string, value: unknown) => {
  if (field === 'attendees') return stable(((value as calendar_v3.Schema$EventAttendee[] | undefined) ?? []).map(a => `${a.email}|${!!a.optional}`).sort());
  return TEXT_FIELDS.has(field) ? stable(value ?? '') : stable(value);
};
/** The fields of one entry that differ from another: what the person edited on it. */
const differingFields = (entry: CalendarEvent, from: CalendarEvent, compare: (field: string, value: unknown) => string = comparable) => {
  const a = entry as Record<string, unknown>;
  const b = from as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(field => !PER_ENTRY.has(field) && compare(field, a[field]) !== compare(field, b[field]));
};
/**
 * True when nothing on the entry is its own but guests' replies: a tentative status counts, a reply does not.
 * A reply, to that entry or to every entry, is a guest's answer to a date the organizer had cancelled, and
 * it changes the entry's version too, so counting it would leave cancelled dates active where 0.5.14 did not.
 */
const asSeriesLeftIt = (entry: CalendarEvent, series: CalendarEvent) =>
  (entry.status ?? 'confirmed') === (series.status ?? 'confirmed') && differingFields(entry, series).length === 0;
const lengthOf = (event: CalendarEvent) =>
  Date.parse(event.end?.dateTime ?? event.end?.date ?? '') - Date.parse(event.start?.dateTime ?? event.start?.date ?? '');
const describeChange = (c: SingleChange) =>
  c.deleted ? 'deleted' : [c.moved && 'moved', c.edited.length > 0 && 'edited'].filter(Boolean).join(' and ');

async function listEntries(calendar: calendar_v3.Calendar, calendarId: string, seriesId: string, showDeleted: boolean) {
  const entries: CalendarEvent[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await calendar.events.instances({ calendarId, eventId: seriesId, showDeleted, maxResults: 2500, pageToken });
    entries.push(...(data.items ?? []));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return entries;
}

/**
 * Google keys a change to one entry of a series to that entry's original start, so a new series time
 * leaves every such change behind: a moved entry snaps back and a deleted one returns. This reads them
 * before the series changes, so they can be put back on the entry for the same date afterwards.
 */
async function readSingleChanges(calendar: calendar_v3.Calendar, calendarId: string, series: CalendarEvent): Promise<SingleChange[]> {
  const zone = series.start?.timeZone ?? undefined;
  const changes: SingleChange[] = [];
  const entries = await listEntries(calendar, calendarId, series.id!, true);
  const perDate = new Map<string | undefined, number>();
  for (const entry of entries) perDate.set(dayOf(entry.originalStartTime, zone), (perDate.get(dayOf(entry.originalStartTime, zone)) ?? 0) + 1);
  for (const entry of entries) {
    const deleted = entry.status === 'cancelled';
    const moved = !deleted && (!sameInstant(entry.start, entry.originalStartTime) || lengthOf(entry) !== lengthOf(series));
    const edited = deleted ? [] : differingFields(entry, series);
    const date = dayOf(entry.originalStartTime, zone);
    if (date && (deleted || moved || edited.length > 0)) changes.push({ date, entry, deleted, moved, edited, alone: perDate.get(date) === 1 });
  }
  return changes;
}

/** A restore failure's message, with its remedy when it has one (a sign-in that could not be saved says how to fix it). */
function describeRestoreError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const resolution = typeof error === 'object' && error !== null ? (error as { resolution?: unknown }).resolution : undefined;
  return typeof resolution === 'string' && resolution ? `${message}. ${resolution}` : message;
}

const CHANGED_SINCE = 'that entry was changed by someone else after the series was edited, so it was left as they left it';
const COULD_NOT_CONFIRM = 'the tool could not confirm that entry still matched the series, so it was left as it was';
const VERSION_CHANGED_AGAIN = 'the entry’s version changed again';
const RESTORATION_CANCELLED = 'the entry was cancelled before restoration could finish';

const atOwnSlotOf = (entry: CalendarEvent, series: CalendarEvent) =>
  sameInstant(entry.start, entry.originalStartTime) && lengthOf(entry) === lengthOf(series);
const samePart = (entry: CalendarEvent, other: CalendarEvent, part: string) => part === 'time'
  ? sameInstant(entry.start, other.start) && sameInstant(entry.end, other.end)
  : comparable(part, (entry as Record<string, unknown>)[part]) === comparable(part, (other as Record<string, unknown>)[part]);
const inheritedPart = (entry: CalendarEvent, parent: CalendarEvent, part: string) =>
  part === 'time' ? atOwnSlotOf(entry, parent) : samePart(entry, parent, part);

async function readRestoreSeries(calendar: calendar_v3.Calendar, calendarId: string, seriesId: string) {
  try {
    const { data } = await calendar.events.get({ calendarId, eventId: seriesId });
    if (data.id !== seriesId || data.status === 'cancelled') throw new Error(COULD_NOT_CONFIRM);
    return data;
  } catch (error) {
    logger.warn({ error: describeRestoreError(error) }, 'Could not read the series again while restoring changes to its entries');
    return undefined;
  }
}

const sameOccurrence = (entry: CalendarEvent, listed: CalendarEvent) =>
  Boolean(listed.id) && entry.id === listed.id && entry.recurringEventId === listed.recurringEventId
  && sameInstant(entry.originalStartTime, listed.originalStartTime);

async function readRestoreOccurrence(calendar: calendar_v3.Calendar, calendarId: string, listed: CalendarEvent) {
  const { data } = await calendar.events.get({ calendarId, eventId: listed.id! });
  if (!sameOccurrence(data, listed)) throw new Error(COULD_NOT_CONFIRM);
  return data;
}

/** Require one strong version tag so If-Match guards the exact snapshot used for a restoration write. */
function restorationVersion(entry: CalendarEvent) {
  if (!hasStrongVersion(entry)) {
    throw new Error('the entry had no usable version tag, so it could not be updated safely');
  }
  return ifUnchanged(entry.etag);
}

/** A revived entry must still be at its original slot and match the series, apart from guest replies. */
async function deletionToPutBack(calendar: calendar_v3.Calendar, calendarId: string, series: CalendarEvent, listed: CalendarEvent, judged?: CalendarEvent) {
  const before = await readRestoreSeries(calendar, calendarId, series.id!);
  let current: CalendarEvent;
  try {
    current = (await calendar.events.get({ calendarId, eventId: listed.id! })).data;
  } catch (error) {
    if (judged) throw new Error(`the entry could not be read again after it changed: ${describeRestoreError(error)}`);
    logger.warn({ error: describeRestoreError(error) }, 'Could not read the entry again; judging it as listed');
    current = listed;
  }
  if (!sameOccurrence(current, listed)) throw new Error(COULD_NOT_CONFIRM);
  if (current.status === 'cancelled') return undefined;
  if (current.attendeesOmitted || !Number.isFinite(lengthOf(current))) throw new Error(COULD_NOT_CONFIRM);
  if (!sameInstant(current.start, current.originalStartTime)) throw new Error(CHANGED_SINCE);

  const leftAs = (parent: CalendarEvent) => !parent.attendeesOmitted && atOwnSlotOf(current, parent) && asSeriesLeftIt(current, parent);
  if (before && leftAs(before)) return current;
  // An inherited edit can land between the reads, including when the first parent read failed.
  const after = await readRestoreSeries(calendar, calendarId, series.id!);
  if (after && leftAs(after)) return current;
  if (before?.attendeesOmitted || after?.attendeesOmitted) throw new Error(COULD_NOT_CONFIRM);
  if ([before, after].some(parent => parent && Number.isFinite(lengthOf(parent)))) throw new Error(CHANGED_SINCE);
  // A retry compares with the occurrence already judged safe, which may have inherited a newer duration.
  if (leftAs(judged ?? series)) return current;
  throw new Error(COULD_NOT_CONFIRM);
}

type PatchFieldState = 'observed' | 'write' | 'different' | 'unconfirmed' | 'superseded' | 'skipped' | 'restored';
type PatchFieldOutcome = { field: string; state: PatchFieldState };

function establishesPart(entry: CalendarEvent, field: string) {
  const hasTimes = Number.isFinite(lengthOf(entry));
  // An unfiltered active event can omit cleared text. A sparse response only establishes text it provides.
  return field === 'time' ? hasTimes : field in entry || hasTimes;
}

function patchFieldOutcomes(
  entry: CalendarEvent, desired: CalendarEvent, fields: string[], parent: CalendarEvent | undefined,
  fallback: CalendarEvent, refused?: PatchFieldOutcome[],
): PatchFieldOutcome[] {
  return fields.map(field => {
    let state: PatchFieldState = 'unconfirmed';
    const previous = refused?.find(result => result.field === field);
    if (establishesPart(entry, field) && establishesPart(desired, field)) {
      if (samePart(entry, desired, field)) state = 'observed';
      else if (previous?.state === 'observed') state = 'superseded';
      else if (parent && establishesPart(parent, field)) state = inheritedPart(entry, parent, field) ? 'write' : 'different';
      else if (establishesPart(fallback, field) && (refused
        ? samePart(entry, fallback, field)
        : inheritedPart(entry, fallback, field))) state = 'write';
    }
    if (state === 'write' && refused && previous?.state !== 'write') state = 'skipped';
    return { field, state };
  });
}

async function restorePatchFields(
  calendar: calendar_v3.Calendar, calendarId: string, series: CalendarEvent, listed: CalendarEvent,
  change: SingleChange, fields: string[], readSeriesAfterListing: () => Promise<CalendarEvent | undefined>,
) {
  let entry = listed;
  const needsRestoration = (snapshot: CalendarEvent, field: string) =>
    !establishesPart(snapshot, field) || !samePart(snapshot, change.entry, field);
  const parent = fields.some(field => needsRestoration(entry, field)) ? await readSeriesAfterListing() : undefined;
  let results = patchFieldOutcomes(entry, change.entry, fields, parent, series);
  if (results.some(result => result.state === 'different')) {
    const fresh = await readRestoreOccurrence(calendar, calendarId, listed).catch(error => {
      logger.warn({ error: describeRestoreError(error) }, 'Could not refresh the entry to check which details came from the series');
      return undefined;
    });
    if (fresh) {
      if (fresh.status === 'cancelled') throw new Error(RESTORATION_CANCELLED);
      entry = fresh;
      results = patchFieldOutcomes(entry, change.entry, fields, parent, series);
    } else {
      results = results.map(result => result.state === 'different' ? { ...result, state: 'unconfirmed' } : result);
    }
  }

  const write = async (parts: string[]) => (await calendar.events.patch({
    calendarId, eventId: listed.id!, sendUpdates: 'none',
    requestBody: Object.fromEntries(parts.flatMap(part => part === 'time'
      ? [['start', change.entry.start], ['end', change.entry.end]]
      : [[part, (change.entry as Record<string, unknown>)[part] ?? '']])),
  }, restorationVersion(entry))).data;

  let failure: string | undefined;
  let versionRefused = false;
  for (const retry of [false, true]) {
    const parts = results.filter(result => result.state === 'write').map(result => result.field);
    if (parts.length === 0) break;
    let response: CalendarEvent;
    try {
      response = await write(parts);
    } catch (error) {
      versionRefused = extractHttpStatus(error) === 412;
      if (retry || !versionRefused) {
        failure = versionRefused ? VERSION_CHANGED_AGAIN : describeRestoreError(error);
        break;
      }
      let fresh: CalendarEvent;
      try {
        fresh = await readRestoreOccurrence(calendar, calendarId, listed);
      } catch (readError) {
        failure = `the entry could not be read again after its version changed. ${describeRestoreError(readError)}`;
        break;
      }
      if (fresh.status === 'cancelled') throw new Error(RESTORATION_CANCELLED);
      const freshParent = parts.some(field => needsRestoration(fresh, field))
        ? await readRestoreSeries(calendar, calendarId, series.id!)
        : undefined;
      results = patchFieldOutcomes(fresh, change.entry, fields, freshParent, entry, results);
      entry = fresh;
      continue;
    }
    const verifiedResponse = response && sameOccurrence(response, listed);
    if (verifiedResponse && response.status === 'cancelled') throw new Error(RESTORATION_CANCELLED);
    results = results.map(result => {
      const { field, state } = result;
      if (verifiedResponse && establishesPart(response, field)) {
        if (samePart(response, change.entry, field)) return { field, state: 'observed' };
        if (state === 'write' || state === 'observed' || !samePart(response, entry, field)) return { field, state: 'superseded' };
        return result;
      }
      return state === 'write' ? { field, state: 'restored' } : result;
    });
    break;
  }
  const reasons = results.flatMap(({ field, state }) => {
    switch (state) {
      case 'different': return [`${field} on that entry differed from the series, so the tool left it as it was`];
      case 'unconfirmed': return [`the tool could not confirm whether ${field} came from the series, so it was left as it was`];
      case 'superseded': return [`${field} was no longer in place at the latest read`];
      case 'skipped': return [`${field} was still missing at the latest read and was outside the update being retried`];
      default: return [];
    }
  });
  const kept = results.some(result => result.state === 'observed' || result.state === 'restored');
  if (failure) {
    const parts = results.filter(result => result.state === 'write').map(result => result.field);
    const qualifier = versionRefused && kept ? ' Kept details were last seen before Google refused the update.' : '';
    reasons.push(`the tool could not confirm restoration of ${parts.join(', ')} (${failure})${qualifier}`);
  }
  return { kept, reasons };
}

/** Match saved changes to unique dates in the new series, and report any detail that could not be kept. */
async function restoreSingleChanges(calendar: calendar_v3.Calendar, calendarId: string, series: CalendarEvent, zone: string | undefined, changes: SingleChange[]) {
  const seriesId = series.id!;
  const kept: SingleChangeOutcome[] = [];
  const notKept: SingleChangeOutcome[] = [];
  if (changes.length === 0) return { kept, notKept };
  let entries: CalendarEvent[];
  try {
    entries = await listEntries(calendar, calendarId, seriesId, true);
  } catch (error) {
    // The series has already changed: a thrown error here would be retried from the top and lose these.
    const reason = `the series' entries could not be read back: ${describeRestoreError(error)}`;
    return { kept, notKept: changes.map(change => ({ date: change.date, change: describeChange(change), reason })) };
  }
  // Pending PATCH fields share a series read after listing. A match with the write response can be a
  // per-date override if the series has since changed.
  let seriesAfterListing: Promise<CalendarEvent | undefined> | undefined;
  const readSeriesAfterListing = () => seriesAfterListing ??= readRestoreSeries(calendar, calendarId, seriesId);
  for (const change of changes) {
    const outcome = { date: change.date, change: describeChange(change) };
    // A date is matched only when it holds one entry of the series before and after, deleted ones counted:
    // with two on one day, the one left could be one the person never touched.
    const onDate = entries.filter(entry => dayOf(entry.originalStartTime, zone) === change.date);
    try {
      if (!change.alone || onDate.length > 1) {
        notKept.push({ ...outcome, reason: 'the series has more than one entry on that date' });
        continue;
      }
      const target = onDate[0];
      if (change.deleted && target?.status === 'cancelled') {
        kept.push(outcome);
        continue;
      }
      if (!target) {
        notKept.push({ ...outcome, reason: 'the series no longer has one entry on that date' });
        continue;
      }
      if (target.status === 'cancelled') throw new Error(RESTORATION_CANCELLED);
      if (change.deleted) {
        const current = await deletionToPutBack(calendar, calendarId, series, target);
        const remove = (entry: CalendarEvent) => calendar.events.delete(
          { calendarId, eventId: target.id!, sendUpdates: 'none' }, restorationVersion(entry));
        if (current) {
          try {
            await remove(current);
          } catch (error) {
            if (extractHttpStatus(error) !== 412) throw error;
            const fresh = await deletionToPutBack(calendar, calendarId, series, target, current);
            if (fresh) await remove(fresh);
          }
        }
        kept.push(outcome);
        continue;
      }
      // Only times, deletions and plain text are written back: guests, reminders and other details are
      // nested or carry other people's replies, so they are reported for the person to redo instead.
      const left = change.edited.filter(field => !TEXT_FIELDS.has(field));
      const restorable = [...(change.moved ? ['time'] : []), ...change.edited.filter(field => TEXT_FIELDS.has(field))];
      const patch = await restorePatchFields(calendar, calendarId, series, target, change, restorable, readSeriesAfterListing);
      if (patch.kept) kept.push(outcome);
      for (const reason of patch.reasons) notKept.push({ ...outcome, reason });
      if (left.length > 0) notKept.push({ ...outcome, reason: `these details changed on that entry are not carried over: ${left.join(', ')}` });
    } catch (error) {
      const reason = extractHttpStatus(error) === 412
        ? `the tool could not confirm cancellation because ${VERSION_CHANGED_AGAIN}`
        : describeRestoreError(error);
      notKept.push({ ...outcome, reason });
    }
  }
  return { kept, notKept };
}

export class CalendarService {
  private driveService?: DriveService;
  private initialized = false;

  /**
   * Initialize the Calendar service and all dependencies
   */
  public async initialize(): Promise<void> {
    try {
      const accountManager = getAccountManager();
      await accountManager.getAuthClient();
      this.driveService = new DriveService();
      await this.driveService.ensureInitialized();
      this.initialized = true;
    } catch (error) {
      if (isPassthroughGoogleError(error)) throw error;
      throw new CalendarError(
        'Failed to initialize Calendar service',
        'INIT_ERROR',
        error instanceof Error ? error.message : 'Unknown error',
        error
      );
    }
  }

  /**
   * Ensure the Calendar service is initialized
   */
  public async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
  }

  /**
   * List all calendars the user has access to (own + shared calendars)
   * Handles pagination to get all calendars
   */
  async listCalendars(email: string): Promise<CalendarListItem[]> {
    const calendar = await this.getCalendarClient(email);

    return this.handleCalendarOperation(email, async () => {
      const calendars: CalendarListItem[] = [];
      let pageToken: string | undefined;

      do {
        const { data } = await calendar.calendarList.list({
          pageToken,
          showHidden: false,
          showDeleted: false
        });

        if (data.items) {
          for (const item of data.items) {
            if (item.id && item.summary) {
              const accessRole = item.accessRole as CalendarListItem['accessRole'] || 'freeBusyReader';
              calendars.push({
                id: item.id,
                summary: item.summary,
                primary: item.primary || false,
                accessRole,
                // canViewEvents is true if accessRole >= reader (reader, writer, or owner)
                canViewEvents: accessRole === 'reader' || accessRole === 'writer' || accessRole === 'owner'
              });
            }
          }
        }

        pageToken = data.nextPageToken ?? undefined;
      } while (pageToken);

      return calendars;
    });
  }

  /**
   * Get an authenticated Google Calendar API client
   */
  private async getCalendarClient(email: string) {
    if (!this.initialized) {
      await this.initialize();
    }
    const accountManager = getAccountManager();
    try {
      const tokenStatus = await accountManager.validateToken(email);
      if (!tokenStatus.valid && tokenStatus.canRetry) {
        // Transient refresh blip, not a dead grant — retryable, not a reconnect demand.
        throw new CalendarError(
          'Calendar sign-in refresh hit a temporary error',
          'TEMPORARY_AUTH_ERROR',
          'Please try again in a moment'
        );
      }
      if (!tokenStatus.valid || !tokenStatus.token) {
        throw new CalendarError(
          'Calendar authentication required',
          'AUTH_REQUIRED',
          'Please authenticate to access calendar'
        );
      }

      // The account's own OAuth client: the shared one would carry whichever account set it last.
      const auth = await accountManager.getAuthClientFor(email);
      auth.setCredentials(tokenStatus.token);
      return google.calendar({ version: 'v3', auth });
    } catch (error) {
      if (isPassthroughGoogleError(error)) throw error;
      if (error instanceof CalendarError) {
        throw error;
      }
      throw new CalendarError(
        'Failed to initialize Calendar client',
        'AUTH_ERROR',
        'Please try again or contact support if the issue persists',
        error
      );
    }
  }

  /**
   * Handle Calendar operations with automatic token refresh on 401/403
   */
  private async handleCalendarOperation<T>(email: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      if (isGoogleRecoveryExhausted(error)) throw error;
      // A failure that may already have written is never run again here: the caller says to check first.
      if (mayHaveWritten(error)) throw error;
      if (isShortWindowRateLimit(error)) throw error;
      if (isGoogleAuthFailure(error)) {
        if (process.env.GOOGLE_WORKSPACE_DISABLE_REFRESH === '1') {
          throw new AccountError(
            'Calendar authentication required',
            'AUTH_REQUIRED',
            'Connect Google Workspace to continue'
          );
        }
        const accountManager = getAccountManager();
        const tokenStatus = await accountManager.validateToken(email);
        if (tokenStatus.valid && tokenStatus.token) {
          (await accountManager.getAuthClientFor(email)).setCredentials(tokenStatus.token);
          return await operation();
        }
        if (!tokenStatus.valid && tokenStatus.canRetry) {
          // Transient refresh blip during 401 recovery — retryable, not a reconnect demand.
          // Mirrors withTokenRenewal so the raw 401 doesn't fall through to the reconnect CTA.
          throw new AccountError(
            'Calendar sign-in refresh hit a temporary error',
            'TEMPORARY_AUTH_ERROR',
            'Please try again in a moment'
          );
        }
      }
      // Google's HTTP answer decides, ahead of any code copied from the response body.
      const status = error && typeof error === 'object'
        ? (error as { response?: { status?: unknown } }).response?.status
          ?? (error as { code?: unknown }).code
        : undefined;
      if (status === 403 || status === '403') {
        const accountManager = getAccountManager();
        const tokenStatus = await accountManager.validateToken(email);
        if (tokenStatus.valid && tokenStatus.token) {
          (await accountManager.getAuthClientFor(email)).setCredentials(tokenStatus.token);
          return await operation();
        }
      }
      throw error;
    }
  }

  /**
   * Turn each requested attachment into a Drive link Calendar can attach.
   * Any failure throws before the event is created, naming the attachment.
   */
  private async resolveAttachmentsForInsert(
    email: string,
    attachments: CreateEventAttachment[],
    uploadedFiles: UploadedFile[] = []
  ): Promise<GoogleEventAttachment[]> {
    if (attachments.length === 0) return [];
    if (!this.driveService) {
      throw new CalendarError(
        'Calendar service not initialized',
        'SERVICE_ERROR',
        'Please ensure the service is initialized before adding attachments'
      );
    }
    const driveService = this.driveService;

    const resolved: GoogleEventAttachment[] = [];
    for (const attachment of attachments) {
      const label = attachment.name || attachment.driveFileId || 'attachment';
      if (!attachment.driveFileId && !attachment.content) {
        throw new CalendarError(
          `Attachment "${label}" needs either a Drive file ID (driveFileId) or base64 content`,
          'INVALID_REQUEST',
          'Nothing was saved to the calendar'
        );
      }

      let file: { id?: string | null; name?: string | null; mimeType?: string | null; webViewLink?: string | null };
      try {
        const result = attachment.driveFileId
          ? await driveService.getFileMetadata(email, attachment.driveFileId)
          : await driveService.uploadFile(email, {
            name: attachment.name,
            mimeType: attachment.mimeType,
            content: Buffer.from(attachment.content!, 'base64'),
          });
        file = result.data ?? {};
        // The file is in Drive from here on, even if what follows fails.
        if (!attachment.driveFileId) {
          // Only a Drive file ID of the expected form is kept: it is quoted in the connector's own text.
          uploadedFiles.push({ id: file.id && DRIVE_FILE_ID.test(file.id) ? file.id : undefined });
        }
      } catch (error) {
        if (isPassthroughGoogleError(error)) throw error;
        // An upload that may have reached Drive keeps that mark.
        throw preserveGoogleRetryDecision(new CalendarError(
          `Could not ${attachment.driveFileId ? 'find the Drive file for' : 'upload'} attachment "${label}": ${describeError(error)}`,
          'ATTACHMENT_ERROR',
          'Nothing was saved to the calendar',
          error
        ), error);
      }

      if (!file.webViewLink) {
        throw new CalendarError(
          `Drive returned no link for attachment "${label}"`,
          'ATTACHMENT_ERROR',
          'Nothing was saved to the calendar'
        );
      }
      resolved.push({
        fileUrl: file.webViewLink,
        title: attachment.name || file.name || 'untitled',
        mimeType: file.mimeType || attachment.mimeType,
      });
    }
    return resolved;
  }

  /**
   * Runs the uploads and the Calendar call of a request with attachments. Files this call uploaded stay
   * in Drive, as in 0.5.14, whatever fails, and the reply names each by its driveFileId: not attached
   * when Google surely made no change (an upload or a later lookup failed, the write was refused, or the
   * call stopped before writing), otherwise perhaps already attached (`wrote`). A failure after an
   * upload is marked as having written, so a token renewal never re-runs the whole tool call and
   * uploads them a second time; the result says to check first.
   */
  private async afterAttachmentUploads<A, T>(
    email: string,
    uploadedFiles: UploadedFile[],
    upload: () => Promise<A>,
    run: (uploaded: A, wrote: () => void) => Promise<T>
  ): Promise<T> {
    let written = false;
    let uploading = true;
    try {
      const uploaded = await upload();
      uploading = false;
      return await run(uploaded, () => { written = true; });
    } catch (error) {
      // A failure marked as possibly written is an upload whose answer was lost while uploading, and the
      // Calendar write once the uploads are done: only the second can have attached anything.
      const mayBeAttached = written || (!uploading && mayHaveWritten(error));
      const left = uploading && mayHaveWritten(error) ? [...uploadedFiles, { unsure: true }] : uploadedFiles;
      const conflict = error instanceof CalendarError && error.code === 'CONFLICT' && uploadedFiles.length > 0;
      const refused = conflict ? eventChanged(left) : error;
      if (left.length > 0) {
        markAfterUpload(refused);
        // Any other failure keeps its own code; the reply still names what is left in Drive.
        if (!conflict && typeof refused === 'object' && refused !== null) noteFilesLeftInDrive(refused, filesLeftNote(left, mayBeAttached));
      }
      throw refused;
    }
  }

  /**
   * Map Calendar event to EventResponse
   */
  private mapEventResponse(event: CalendarEvent): EventResponse {
    const attachments = toAttachmentReferences(event.attachments);

    // Properly map all-day events (date only) vs timed events (dateTime)
    const isAllDay = !event.start?.dateTime;
    
    return {
      id: event.id!,
      // events.get still answers for a deleted event or occurrence, sometimes with little more than this status.
      deleted: event.status === 'cancelled' || undefined,
      summary: event.summary || '',
      description: event.description || undefined,
      location: event.location || undefined,
      start: isAllDay ? {
        date: event.start?.date || '',
        timeZone: event.start?.timeZone || undefined
      } : {
        dateTime: event.start?.dateTime || '',
        timeZone: event.start?.timeZone || 'UTC'
      },
      end: isAllDay ? {
        date: event.end?.date || '',
        timeZone: event.end?.timeZone || undefined
      } : {
        dateTime: event.end?.dateTime || '',
        timeZone: event.end?.timeZone || 'UTC'
      },
      attendees: event.attendees?.map(attendee => ({
        email: attendee.email!,
        responseStatus: attendee.responseStatus || undefined
      })),
      organizer: event.organizer ? {
        email: event.organizer.email!,
        self: event.organizer.self || false
      } : undefined,
      attachments: attachments?.length ? attachments : undefined,
      htmlLink: event.htmlLink || undefined,
      hangoutLink: event.hangoutLink || undefined,
      conferenceData: event.conferenceData ? {
        entryPoints: event.conferenceData.entryPoints?.map(ep => ({
          entryPointType: ep.entryPointType || undefined,
          uri: ep.uri || undefined,
          label: ep.label || undefined
        })),
        conferenceId: event.conferenceData.conferenceId || undefined
      } : undefined,
      colorId: event.colorId || undefined,
      etag: event.etag || undefined
    };
  }

  /**
   * Retrieve calendar events with optional filtering.
   * Automatically paginates to get all events in the time range (up to maxResults).
   */
  async getEvents({ email, query, maxResults = 10, timeMin, timeMax, pageToken: initialPageToken, calendarId }: GetEventsParams): Promise<EventResponse[]> {
    const calendar = await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    // Google Calendar API requires timeMin when orderBy: 'startTime' is set.
    // Default to now if not provided.
    const effectiveTimeMin = timeMin || new Date().toISOString();

    return this.handleCalendarOperation(email, async () => {
      const params: calendar_v3.Params$Resource$Events$List = {
        calendarId: targetCalendarId,
        // Request up to 250 per page (Google's max) for efficiency
        maxResults: Math.min(maxResults, 250),
        singleEvents: true,
        orderBy: 'startTime',
        timeMin: effectiveTimeMin
      };

      if (query) {
        params.q = query;
      }

      if (timeMax) {
        try {
          const date = new Date(timeMax);
          if (isNaN(date.getTime())) {
            throw new Error('Invalid date');
          }
          params.timeMax = date.toISOString();
        } catch (error) {
          throw new CalendarError(
            'Invalid date format',
            'INVALID_DATE',
            'Please provide dates in ISO format or YYYY-MM-DD format',
            error
          );
        }
      }

      try {
        // Paginate to get all events up to maxResults
        const allEvents: CalendarEvent[] = [];
        let pageToken: string | undefined = initialPageToken;

        do {
          const { data } = await calendar.events.list({
            ...params,
            pageToken
          });

          if (data.items) {
            allEvents.push(...data.items);
          }

          pageToken = data.nextPageToken ?? undefined;

          // Stop if we've reached the requested maxResults
          if (allEvents.length >= maxResults) {
            break;
          }
        } while (pageToken);

        // Trim to maxResults if we got more
        const trimmedEvents = allEvents.slice(0, maxResults);

        if (trimmedEvents.length === 0) {
          return [];
        }

        return trimmedEvents.map(event => this.mapEventResponse(event));
      } catch (error: any) {
        if (isGoogleRecoveryExhausted(error)) throw error;
        if (isShortWindowRateLimit(error)) throw error;
        // Handle permission errors for shared calendars
        if (calendarId && calendarId !== 'primary' && (error.code === 403 || error.status === 403)) {
          throw new CalendarError(
            "You don't have permission to view events on this calendar. " +
            "Your access may be 'freeBusyReader' only. Use find_free_slots to check availability instead.",
            'PERMISSION_DENIED',
            `Calendar ID: ${calendarId}`,
            error
          );
        }
        throw error;
      }
    });
  }

  /**
   * Retrieve a single calendar event by ID
   * @param email User's email address for authentication
   * @param eventId Event ID to retrieve
   * @param calendarId Optional calendar ID (defaults to 'primary')
   */
  async getEvent(email: string, eventId: string, calendarId?: string): Promise<EventResponse> {
    assertPathId(eventId, 'event_id');
    const calendar = await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    return this.handleCalendarOperation(email, async () => {
      try {
        const { data: event } = await calendar.events.get({
          calendarId: targetCalendarId,
          eventId
        });

        if (!event) {
          throw new CalendarError(
            'Event not found',
            'NOT_FOUND',
            `No event found with ID: ${eventId}`
          );
        }

        return this.mapEventResponse(event);
      } catch (error: any) {
        if (isPassthroughGoogleError(error)) throw error;
        // Handle not found errors with helpful hint for primary calendar
        if (error.code === 404 || error.status === 404) {
          const hint = targetCalendarId === 'primary'
            ? "Event not found on calendar 'primary'. If this event belongs to a shared calendar, provide the calendarId parameter."
            : `Event not found on calendar '${targetCalendarId}'.`;
          throw new CalendarError(
            hint,
            'NOT_FOUND',
            `Event ID: ${eventId}`,
            error
          );
        }
        // Handle permission errors for shared calendars
        if (calendarId && calendarId !== 'primary' && (error.code === 403 || error.status === 403)) {
          throw new CalendarError(
            "You don't have permission to view events on this calendar. " +
            "Your access may be 'freeBusyReader' only. Use find_free_slots to check availability instead.",
            'PERMISSION_DENIED',
            `Calendar ID: ${calendarId}`,
            error
          );
        }
        throw error;
      }
    });
  }

  /**
   * Create a new calendar event
   */
  async createEvent({ email, summary, description, location, start, end, attendees, attachments = [], calendarId, recurrence, reminders, colorId, transparency }: CreateEventParams): Promise<CreateEventResponse> {
    // Checks the sign-in before any file is uploaded.
    await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    // Resolved once, outside the insert's auth retry, so a retry never uploads twice.
    const uploadedFiles: UploadedFile[] = [];
    const uploadAll = () => this.resolveAttachmentsForInsert(email, attachments, uploadedFiles);

    return this.afterAttachmentUploads(email, uploadedFiles, uploadAll, (eventAttachments, wrote) => this.handleCalendarOperation(email, async () => {
      // Taken after the uploads: this account's own client, with any sign-in renewed while they ran.
      const calendar = await this.getCalendarClient(email);
      const eventData: calendar_v3.Schema$Event = {
        summary,
        description,
        location,
        start,
        end,
        attendees: attendees?.map(attendee => ({ email: attendee.email })),
        attachments: eventAttachments.length > 0 ? eventAttachments : undefined,
        recurrence,
        reminders,
        colorId,
        transparency
      };

      try {
        const { data: event } = await calendar.events.insert({
          calendarId: targetCalendarId,
          requestBody: eventData,
          sendUpdates: 'all',
          // Calendar drops attachments from the request without this.
          ...(eventAttachments.length > 0 ? { supportsAttachments: true } : {})
        }).catch(markIfMayHaveRun);
        wrote();

        if (!event.id || !event.summary) {
          throw new CalendarError(
            'Failed to create event',
            'CREATE_ERROR',
            'Event creation response was incomplete'
          );
        }

        // Format human-readable confirmation with day-of-week to help LLM verify correct date
        const eventStart = event.start?.dateTime || event.start?.date;
        const eventEnd = event.end?.dateTime || event.end?.date;
        const eventTimezone = event.start?.timeZone || start.timeZone || 'UTC';
        let scheduledFor = '';
        if (eventStart) {
          if (event.start?.date) {
            // All-day event - use UTC construction + UTC formatting to preserve the civil date.
            // new Date('YYYY-MM-DD') parses as UTC midnight; using Date.UTC() + timeZone:'UTC'
            // guarantees the displayed date matches the input regardless of host timezone.
            const [year, month, day] = event.start.date.split('-').map(Number);
            const dateStr = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', {
              weekday: 'long',
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              timeZone: 'UTC',
            });
            scheduledFor = `${dateStr} (all day)`;
          } else if (eventEnd) {
            // Timed event - include time range with timezone
            const startDate = new Date(eventStart);
            const dateOptions: Intl.DateTimeFormatOptions = {
              weekday: 'long',
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              timeZone: eventTimezone
            };
            const timeOptions: Intl.DateTimeFormatOptions = {
              hour: 'numeric',
              minute: '2-digit',
              timeZone: eventTimezone
            };
            const datePart = startDate.toLocaleDateString('en-US', dateOptions);
            const startTime = startDate.toLocaleTimeString('en-US', timeOptions);
            const endTime = new Date(eventEnd).toLocaleTimeString('en-US', timeOptions);
            scheduledFor = `${datePart} ${startTime}–${endTime} (${eventTimezone})`;
          }
        }

        return {
          id: event.id,
          summary: event.summary,
          htmlLink: event.htmlLink || '',
          scheduledFor,
          attachments: toAttachmentReferences(event.attachments)
        };
      } catch (error: any) {
        if (isGoogleRecoveryExhausted(error)) throw error;
        if (isShortWindowRateLimit(error)) throw error;
        // Handle permission errors for shared calendars
        if (targetCalendarId !== 'primary' && (error.code === 403 || error.status === 403)) {
          throw new CalendarError(
            "You don't have permission to create events on this calendar. " +
            "You need 'writer' access to add events to shared calendars. " +
            "Use list_workspace_calendars to check your access level.",
            'PERMISSION_DENIED',
            `Calendar ID: ${targetCalendarId}`,
            error
          );
        }
        throw error;
      }
    }));
  }

  /**
   * Manage calendar event responses and updates
   */
  async manageEvent({ email, eventId, action, comment, newTimes, calendarId, attachments = [], attendees, expectedEtag, ...fields }: ManageEventParams): Promise<ManageEventResponse> {
    assertPathId(eventId, 'event_id');
    // Checks the sign-in before any file is uploaded.
    await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    // Resolved before the Calendar call and its retry, so that retry never uploads twice.
    const uploads = action === 'update_time' ? attachments : [];
    // A given etag is checked against the event as it is now. With one, a guest list replaces the
    // event's guests; without one, it only adds the guests not yet invited.
    const checksVersion = expectedEtag !== undefined;
    const guests = action === 'update_time' ? attendees : undefined;
    // The version the event had when it was checked before the uploads. A guest edit is written from
    // that same event: if it changes while the files upload, the edit is refused rather than written
    // over the change.
    let checkedVersion = expectedEtag;
    if (uploads.length > 0) {
      // The event is read before any file goes to Drive: an event that cannot be reached, one
      // changed since the caller's read, or one whose guests cannot be written safely is refused
      // with no file left behind.
      await this.handleCalendarOperation(email, async () => {
        const calendar = await this.getCalendarClient(email);
        const { data } = await calendar.events.get({ calendarId: targetCalendarId, eventId });
        // Google still returns a cancelled event (or occurrence) to a read.
        if (data?.status === 'cancelled') {
          throw new CalendarError('Event not found', 'NOT_FOUND', `The event ${eventId} has been cancelled`);
        }
        if (checksVersion && expectedEtag !== data?.etag) throw eventChanged([]);
        if (guests) {
          assertGuestsWritable(data, eventId);
          checkedVersion = data?.etag ?? undefined;
        }
      });
    }
    const uploadedFiles: UploadedFile[] = [];
    const uploadAll = () => this.resolveAttachmentsForInsert(email, uploads, uploadedFiles);

    return this.afterAttachmentUploads(email, uploadedFiles, uploadAll, (newAttachments, wrote) => this.handleCalendarOperation(email, async () => {
      // Taken after the uploads: this account's own client, with any sign-in renewed while they ran.
      const calendar = await this.getCalendarClient(email);
      const event = await calendar.events.get({
        calendarId: targetCalendarId,
        eventId
      });

      if (!event.data) {
        throw new CalendarError(
          'Event not found',
          'NOT_FOUND',
          `No event found with ID: ${eventId}`
        );
      }

      switch (action) {
        case 'accept':
        case 'decline':
        case 'tentative': {
          const responseStatus = action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'tentative';
          const target = { calendarId: targetCalendarId, eventId };
          const readEvent = async () => (await calendar.events.get(target)).data;
          let isPrimary: boolean | undefined = targetCalendarId === 'primary' ? true : undefined;

          const assertLive = (read: CalendarEvent) => {
            if (!read || read.status === 'cancelled' || (read.id && read.id !== eventId)) {
              throw new CalendarError('Event not found', 'NOT_FOUND', 'Open the invitation in Google Calendar and check that it is still on the selected calendar.');
            }
          };
          const findRespondent = async (read: CalendarEvent) => {
            assertLive(read);
            const attendees = read.attendees ?? [];
            const accountRows = attendees.filter(row => row.email?.toLowerCase() === email.toLowerCase());
            if (accountRows.length > 1) return;
            const [accountRow] = accountRows;
            if (!isPrimary && !read.attendeesOmitted && accountRow) return accountRow;

            const selfRows = attendees.filter(row => row.self);
            if (selfRows.length > 1 || (accountRow && selfRows[0] && accountRow !== selfRows[0])) return;
            const respondent = accountRow ?? selfRows[0];
            if (!respondent?.email || uniqueAttendee(attendees, respondent.email) !== respondent) return;
            // On a named copy, Calendar's self flag identifies the copy. A matching account row
            // with that flag proves both the connected attendee and the copy in the same read.
            if (isPrimary || (accountRow && accountRow === selfRows[0])) return respondent;

            if (isPrimary === undefined) {
              const { data } = await calendar.calendarList.get({ calendarId: targetCalendarId })
                .catch((error: unknown) => {
                  if (extractHttpStatus(error) === 404) return { data: undefined };
                  throw error;
                });
              isPrimary = data?.primary === true;
            }
            if (isPrimary) return respondent;
          };
          const completed = (read: CalendarEvent) => ({
            success: true,
            eventId,
            action,
            status: 'completed' as const,
            htmlLink: read.htmlLink || undefined,
          });
          const reply = (read: CalendarEvent, respondent: GuestRow) => {
            if (!hasStrongVersion(read)) {
              throw new CalendarError('Google Calendar did not provide a usable event version for this reply.',
                'INVALID_REQUEST', 'Open the invitation in Google Calendar and reply there.');
            }
            const requestBody = read.attendeesOmitted
              ? { attendeesOmitted: true, attendees: [{ email: respondent.email, responseStatus }] }
              : { attendees: read.attendees?.map(row => row === respondent ? { ...row, responseStatus } : row) };
            return calendar.events.patch({
              ...target,
              sendUpdates: 'all',
              requestBody,
            }, ifUnchanged(read.etag)).catch(markIfMayHaveRun);
          };

          let snapshot = event.data;
          let respondent = await findRespondent(snapshot);
          if (!respondent || (!hasStrongVersion(snapshot) && respondent.responseStatus !== responseStatus)) {
            snapshot = await readEvent();
            respondent = await findRespondent(snapshot);
          }
          if (!respondent?.email) {
            throw new CalendarError('Google Calendar did not identify you as an attendee on this invitation.',
              'INVALID_REQUEST', 'Open the invitation on your primary calendar in Google Calendar and reply there.');
          }
          if (respondent.responseStatus === responseStatus) return completed(snapshot);

          const respondentEmail = respondent.email;
          let updatedEvent: CalendarEvent;
          try {
            ({ data: updatedEvent } = await reply(snapshot, respondent));
          } catch (error) {
            if (!isDefiniteVersionConflict(error)) throw error;
            // Google refused the first write. The same attendee must still have the same prior
            // response on the fresh copy before another conditional write can notify the guests.
            try {
              const fresh = await readEvent();
              const freshRespondent = await findRespondent(fresh);
              if (freshRespondent?.email?.toLowerCase() !== respondentEmail.toLowerCase()) throw eventChanged([]);
              if (freshRespondent.responseStatus === responseStatus) return completed(fresh);
              if (respondent.responseStatus == null || freshRespondent.responseStatus !== respondent.responseStatus) {
                throw eventChanged([]);
              }
              ({ data: updatedEvent } = await reply(fresh, freshRespondent).catch((retryError: unknown) => {
                if (isDefiniteVersionConflict(retryError)) throw eventChanged([]);
                throw retryError;
              }));
            } catch (recoveryError) {
              if (mayHaveWritten(recoveryError)) throw recoveryError;
              const accessRefused = isGoogleAuthFailure(recoveryError)
                || (extractHttpStatus(recoveryError) === 403
                  && !isShortWindowRateLimit(recoveryError) && !isGoogleRecoveryExhausted(recoveryError));
              if (!accessRefused) throw recoveryError;
              // Passing the refusal as a cause would let renewal restart with a new snapshot.
              throw new CalendarError(
                'Google Calendar refused access after the invitation changed. This attempt did not apply your reply.',
                'RSVP_INTERRUPTED',
                'Open the invitation in Google Calendar with the connected account. Sign in if prompted, then reply there.'
              );
            }
          }

          const confirmsReply = (read: CalendarEvent) => read && read.status !== 'cancelled'
            && (!read.id || read.id === eventId)
            && uniqueAttendee(read.attendees ?? [], respondentEmail)?.responseStatus === responseStatus;
          try {
            if (confirmsReply(updatedEvent)) return completed(updatedEvent);
            const confirmed = await readEvent();
            if (confirmsReply(confirmed)) return completed(confirmed);
            throw new CalendarError('Google Calendar did not confirm your reply.', 'INVALID_REQUEST',
              'Check the invitation in Google Calendar before replying again.');
          } catch (error) {
            // A successful PATCH can already have notified guests, even if the confirming GET fails.
            throw markMayHaveWritten(error instanceof Error ? error : new Error('Could not confirm the Calendar reply.', { cause: error }));
          }
        }

        case 'propose_new_time': {
          if (!newTimes || newTimes.length === 0) {
            throw new CalendarError(
              'No proposed times provided',
              'INVALID_REQUEST',
              'Please provide at least one proposed time'
            );
          }

          const counterProposal = await calendar.events.insert({
            calendarId: 'primary',
            requestBody: {
              summary: `Counter-proposal: ${event.data.summary}`,
              description: `Counter-proposal for original event.\n\nComment: ${comment || 'No comment provided'}\n\nOriginal event: ${event.data.htmlLink}`,
              start: newTimes[0].start,
              end: newTimes[0].end,
              attendees: event.data.attendees
            }
          });

          return {
            success: true,
            eventId,
            action,
            status: 'proposed',
            htmlLink: counterProposal.data.htmlLink || undefined,
            proposedTimes: newTimes.map(time => ({
              start: { dateTime: time.start.dateTime, timeZone: time.start.timeZone || 'UTC' },
              end: { dateTime: time.end.dateTime, timeZone: time.end.timeZone || 'UTC' }
            }))
          };
        }

        case 'update_time': {
          const hasNewTime = !!newTimes && newTimes.length > 0;
          const changes: CalendarEvent = Object.fromEntries(
            // null is dropped too: an omitted field must never clear what the event has.
            Object.entries(fields).filter(([, value]) => value != null)
          );
          // With an etag, the list given is the new guest list, made from the event as the caller read
          // it: if the event has changed since, a guest someone else added would be dropped, so refuse
          // instead. A caller who gives an etag without guests gets the same check, and a guest edit
          // with files is held to the version checked before they uploaded.
          if (checkedVersion !== undefined && checkedVersion !== event.data.etag) throw eventChanged(uploadedFiles);
          let guestReport: GuestPlan | undefined;
          if (guests) {
            // Checked again on this read, the one the guest list is written from.
            assertGuestsWritable(event.data, eventId);
            guestReport = checksVersion
              ? replaceGuests(event.data.attendees ?? [], guests)
              : addGuests(event.data.attendees ?? [], guests);
            if (guestReport.attendees) changes.attendees = guestReport.attendees;
          }
          if (newAttachments.length > 0) {
            changes.attachments = [...(event.data.attachments ?? []), ...newAttachments];
          }
          const readDependent = !!changes.attendees || !!changes.attachments;
          if (!hasNewTime && Object.keys(changes).length === 0 && guestReport) {
            throw new CalendarError(
              'Every guest given is already invited, so nothing was changed.',
              'INVALID_REQUEST',
              REMOVE_GUESTS_HINT
            );
          }
          if (!hasNewTime && Object.keys(changes).length === 0) {
            throw new CalendarError(
              'Nothing to change',
              'INVALID_REQUEST',
              'Pass new_times or at least one event field (summary, description, location, attendees, attachments, recurrence, reminders, color_id, transparency)'
            );
          }

          // A new time or repeat rule for a whole series drops the person's changes to single entries
          // of it; keep them, or report the ones that no longer have a date to go on.
          const series = event.data;
          // The zone counts too: the series repeats by its zone's clock, so a new zone re-keys its entries.
          const newZone = hasNewTime ? newTimes[0].start?.timeZone ?? series.start?.timeZone : series.start?.timeZone;
          const seriesTimeChanges = hasNewTime && !!series.recurrence?.length &&
            (!sameInstant(newTimes[0].start, series.start) || !sameInstant(newTimes[0].end, series.end) || newZone !== series.start?.timeZone);
          const seriesRuleChanges = !!series.recurrence?.length && !!changes.recurrence &&
            stable(changes.recurrence) !== stable(series.recurrence);
          const singleChanges = seriesTimeChanges || seriesRuleChanges ? await readSingleChanges(calendar, targetCalendarId, series) : [];

          const { data: updatedEvent } = await calendar.events.patch({
            calendarId: targetCalendarId,
            eventId,
            requestBody: {
              ...changes,
              ...(hasNewTime ? { start: newTimes[0].start, end: newTimes[0].end } : {})
            },
            sendUpdates: 'all',
            // Calendar drops attachments from the request without this.
            ...(newAttachments.length > 0 ? { supportsAttachments: true } : {})
          // The guest list and the attachments are written from the event as read: if it has
          // changed since, Google refuses the edit rather than losing the other change.
          // A caller's etag holds for the write too, whatever it changes.
          }, readDependent || checksVersion ? ifUnchanged(event.data.etag) : {}).catch(refuseIfChanged(uploadedFiles, markIfMayHaveRun));
          wrote();
          const { kept, notKept } = await restoreSingleChanges(calendar, targetCalendarId, { ...updatedEvent, id: eventId }, updatedEvent.start?.timeZone ?? newZone ?? undefined, singleChanges);

          return {
            success: true,
            eventId,
            action,
            status: 'updated',
            htmlLink: updatedEvent.htmlLink || undefined,
            ...(guestReport ? { guests: reportGuests(guestReport, updatedEvent) } : {}),
            ...(kept.length ? { singleEntryChangesKept: kept } : {}),
            ...(notKept.length ? { singleEntryChangesNotKept: notKept } : {})
          };
        }

        default:
          throw new CalendarError(
            'Supported actions are: accept, decline, tentative, propose_new_time, update_time',
            'INVALID_ACTION',
            'Invalid action'
          );
      }
    }));
  }

  /**
   * Delete a calendar event
   * 
   * @param email User's email address
   * @param eventId ID of the event to delete
   * @param sendUpdates Whether to send update notifications
   * @param deletionScope For recurring events, specifies which instances to delete
   * @param calendarId Optional calendar ID (defaults to 'primary')
   */
  async deleteEvent(
    email: string, 
    eventId: string, 
    sendUpdates: 'all' | 'externalOnly' | 'none' = 'all',
    deletionScope?: 'entire_series' | 'this_and_following',
    calendarId?: string
  ): Promise<void> {
    assertPathId(eventId, 'event_id');
    const calendar = await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    return this.handleCalendarOperation(email, async () => {
      // No deletion scope: delete exactly the event given (an occurrence id cancels that occurrence).
      if (!deletionScope) {
        await calendar.events.delete({
          calendarId: targetCalendarId,
          eventId,
          sendUpdates
        });
        return;
      }

      const { data: event } = await calendar.events.get({
        calendarId: targetCalendarId,
        eventId
      });

      // Entire series: given an occurrence, delete its series, not just that occurrence.
      if (deletionScope === 'entire_series') {
        await calendar.events.delete({
          calendarId: targetCalendarId,
          eventId: event.recurringEventId || eventId,
          sendUpdates
        });
        return;
      }
        
      if (!event.recurringEventId && !event.recurrence) {
        throw new CalendarError(
          'Deletion scope can only be applied to recurring events',
          'INVALID_REQUEST',
          'The specified event is not recurring'
        );
      }

      // this_and_following: act only on the case planThisAndFollowing can prove.
      const seriesId = event.recurringEventId || eventId;
      const series = event.recurringEventId
        ? (await calendar.events.get({ calendarId: targetCalendarId, eventId: seriesId })).data
        : event;
      const plan = planThisAndFollowing(series, event.recurringEventId ? event : undefined);

      if (plan.kind === 'whole-series') {
        await calendar.events.delete({ calendarId: targetCalendarId, eventId: seriesId, sendUpdates });
        return;
      }

      // Not atomic: if the DELETE fails after the PATCH, the series stays cut and the error is reported.
      await calendar.events.patch({
        calendarId: targetCalendarId,
        eventId: seriesId,
        sendUpdates,
        requestBody: { recurrence: plan.recurrence }
      });
      await calendar.events.delete({ calendarId: targetCalendarId, eventId, sendUpdates });
    });
  }
}

/** A file this call uploaded to Drive to attach it, by its Drive ID only: a name may come from outside. */
interface UploadedFile {
  id?: string;
  /** An upload whose answer was lost: a file may be in Drive, its ID unknown. */
  unsure?: boolean;
}

const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** One strong version tag, so If-Match holds a write to the exact snapshot it was made from. */
function hasStrongVersion(entry: CalendarEvent): boolean {
  return !!entry.etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(entry.etag);
}

const REMOVE_GUESTS_HINT = 'Without expected_etag, a guest list only adds guests. To remove a guest, read the event (get_workspace_calendar_event) and pass the whole new guest list with expected_etag set to the etag it returns.';

/**
 * A guest list is written over the event as read, so that read must be the whole, live event with a
 * version Google can hold the write to; otherwise guests the read left out could be dropped.
 */
function assertGuestsWritable(event: CalendarEvent | undefined, eventId: string): void {
  if (!event || event.status === 'cancelled') {
    throw new CalendarError('Event not found', 'NOT_FOUND', `The event ${eventId} has been cancelled`);
  }
  if (event.attendeesOmitted) {
    throw new CalendarError(
      'The guest list Google returned for this event is incomplete, so the guests were not changed.',
      'INVALID_REQUEST',
      'Nothing was changed. Change the other fields without attendees, or change the guests in Google Calendar.'
    );
  }
  if (!hasStrongVersion(event)) {
    throw new CalendarError(
      'Google returned the event without a usable version, so the guests could not be changed safely.',
      'INVALID_REQUEST',
      'Nothing was changed. Read the event again, then make the edit again.'
    );
  }
}

type GuestRow = calendar_v3.Schema$EventAttendee;

function uniqueAttendee(attendees: GuestRow[], email: string): GuestRow | undefined {
  const address = email.toLowerCase();
  const matches = attendees.filter(row => row.email?.toLowerCase() === address);
  return matches.length === 1 ? matches[0] : undefined;
}

function isDefiniteVersionConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { response?: { status?: unknown } }).response?.status === 412
    && !mayHaveWritten(error);
}

interface GuestPlan {
  mode: 'add' | 'replace';
  /** The guest list to write, or none when every guest given is already invited. */
  attendees?: GuestRow[];
  /** Addresses this write puts on the guest list that the event did not have. */
  invited: string[];
}

/**
 * Without a version the caller's list may be from an older read, so a guest missing from it may
 * just be one they never saw: every current row is kept exactly as Google has it (replies and all),
 * and each address not yet on the event is added once.
 */
function addGuests(current: GuestRow[], requested: Array<{ email: string }>): GuestPlan {
  const onEvent = new Set(current.flatMap(row => (row.email ? [row.email.toLowerCase()] : [])));
  const invited: string[] = [];
  for (const { email } of requested) {
    const key = email.toLowerCase();
    if (onEvent.has(key)) continue;
    onEvent.add(key);
    invited.push(email);
  }
  return {
    mode: 'add',
    attendees: invited.length > 0 ? [...current, ...invited.map(email => ({ email }))] : undefined,
    invited,
  };
}

/** With the current version, the list given is the whole new list; guests who stay keep their rows. */
function replaceGuests(current: GuestRow[], requested: Array<{ email: string }>): GuestPlan {
  const rows = new Map<string, GuestRow>();
  for (const row of current) {
    const key = row.email?.toLowerCase();
    if (key && !rows.has(key)) rows.set(key, row);
  }
  const seen = new Set<string>();
  const attendees: GuestRow[] = [];
  const invited: string[] = [];
  for (const { email } of requested) {
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const row = rows.get(key);
    if (!row) invited.push(email);
    attendees.push(row ?? { email });
  }
  return { mode: 'replace', attendees, invited };
}

const emailsOf = (rows: GuestRow[]) => new Set(rows.flatMap(row => (row.email ? [row.email.toLowerCase()] : [])));

/**
 * What Google's reply to the write shows about the guests: the mode is what was asked, the result
 * only what the reply confirms. A new guest is confirmed when the reply lists them, even in a partial
 * list; a replacement only when the reply's whole guest list is the one written. Neither says whether
 * invitation emails reached anyone.
 */
function reportGuests(plan: GuestPlan, reply: CalendarEvent): NonNullable<ManageEventResponse['guests']> {
  if (!plan.attendees) {
    return { mode: plan.mode, result: 'unchanged', note: `Every guest given was already invited, so the guest list was left as it is. ${REMOVE_GUESTS_HINT}` };
  }
  const listed = emailsOf(reply.attendees ?? []);
  const confirmed = plan.invited.filter(email => listed.has(email.toLowerCase()));
  const notConfirmed = plan.invited.filter(email => !listed.has(email.toLowerCase()));
  const intended = emailsOf(plan.attendees);
  const confirmedAll = plan.mode === 'add'
    ? notConfirmed.length === 0
    : !reply.attendeesOmitted && Array.isArray(reply.attendees)
      && listed.size === intended.size && [...intended].every(email => listed.has(email));
  return {
    mode: plan.mode,
    result: confirmedAll ? (plan.mode === 'add' ? 'added' : 'replaced') : 'not_confirmed',
    ...(confirmed.length ? { confirmed } : {}),
    ...(notConfirmed.length ? { notConfirmed } : {}),
    ...(confirmedAll ? {} : {
      note: plan.mode === 'add'
        ? "Google accepted the edit, but its reply does not list these new guests, so their addition is not confirmed. Check the event in Google Calendar before inviting them again."
        : "Google accepted the edit, but its reply does not show the whole new guest list, so the replacement is not confirmed. Check the event in Google Calendar before changing the guests again.",
    }),
  };
}

/** Ask Google to refuse the write if the event is no longer the version that was read. */
function ifUnchanged(etag: string | null | undefined): { headers?: Record<string, string> } {
  return etag ? { headers: { 'If-Match': etag } } : {};
}

/**
 * Google refused the write because the event changed after it was read (412): the event is as the
 * other change left it. Files this call already uploaded stay in Drive, so the reply names them for
 * the next attempt to attach by ID rather than upload again.
 */
function refuseIfChanged(uploadedFiles: UploadedFile[], otherwise: (error: unknown) => never = error => { throw error; }) {
  return (error: unknown): never => {
    if (extractHttpStatus(error) !== 412) return otherwise(error);
    throw eventChanged(uploadedFiles);
  };
}

/**
 * What the reply says about files this call uploaded that are still in Drive: not attached when Calendar
 * cannot have written, otherwise perhaps already attached. Every ID known is named.
 */
function filesLeftNote(uploadedFiles: UploadedFile[], mayBeAttached = false): string {
  const sure = uploadedFiles.filter(file => !file.unsure);
  const ids = sure.flatMap(file => (file.id ? [file.id] : []));
  const where = mayBeAttached
    ? 'were uploaded to Drive and may already be attached to the event; check the event before removing them or attaching them again'
    : 'were already uploaded to Drive and are not attached';
  const notes: string[] = [];
  if (sure.length > 0 && ids.length === sure.length) notes.push(`Files ${where}; their driveFileId values: ${ids.join(', ')}.`);
  else if (sure.length > 0 && ids.length === 0) notes.push(`${sure.length} file(s) ${where}.`);
  else if (sure.length > 0) notes.push(`${sure.length} file(s) ${where}; the driveFileId values known: ${ids.join(', ')}.`);
  if (uploadedFiles.some(file => file.unsure)) notes.push('The answer to an upload was lost, so a file may be in Drive with its driveFileId unknown; look for it in Drive before uploading it again.');
  return notes.join(' ');
}

function eventChanged(uploadedFiles: UploadedFile[]): CalendarError {
  const named = uploadedFiles.every(file => file.id);
  return new CalendarError(
    !uploadedFiles.length
      ? 'The event changed while it was being edited, so the event was not changed.'
      : `The event changed while it was being edited, so the event was not changed. ${filesLeftNote(uploadedFiles)}`,
    'CONFLICT',
    !uploadedFiles.length
      ? 'Read the event again, then make the edit again.'
      : named
        ? 'Read the event again, then make the edit again, attaching these files by their driveFileId instead of uploading them again.'
        : 'Read the event again, find the uploaded files in Drive, then make the edit again attaching them by their driveFileId instead of uploading them again.'
  );
}

function markAfterUpload(error: unknown): void {
  if (typeof error === 'object' && error !== null) markMayHaveWritten(error);
}

/**
 * For a write that tells guests (`sendUpdates: 'all'`) or appends attachments: if it may have gone
 * through, it is never run again by a recovery step, and the result says to check first, since a
 * second run would send the guests another notice or attach the files twice.
 */
function markIfMayHaveRun(error: unknown): never {
  if (requestMayHaveRun(error)) markAfterUpload(error);
  throw error;
}
