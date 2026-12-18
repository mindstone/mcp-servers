import { isGoogleRecoveryExhausted, isShortWindowRateLimit, markMayHaveWritten, mayHaveWritten, preserveGoogleRetryDecision, requestMayHaveRun } from '../../utils/google-retry.js';
import { google, calendar_v3 } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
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
const differingFields = (entry: CalendarEvent, from: CalendarEvent) => {
  const a = entry as Record<string, unknown>;
  const b = from as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(field => !PER_ENTRY.has(field) && comparable(field, a[field]) !== comparable(field, b[field]));
};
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

/**
 * Puts each change back on the series' entry for the same date (dates in the series' zone after the change,
 * which may differ from before it), writing only what differs, so a change
 * still in place is kept as it is. One that has no entry on that date any more (the series moved to
 * another day), that cannot be read back, or that Google refuses is returned as not kept, never dropped.
 */
/** A restore failure's message, with its remedy when it has one (a sign-in that could not be saved says how to fix it). */
function describeRestoreError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const resolution = typeof error === 'object' && error !== null ? (error as { resolution?: unknown }).resolution : undefined;
  return typeof resolution === 'string' && resolution ? `${message}. ${resolution}` : message;
}

async function restoreSingleChanges(calendar: calendar_v3.Calendar, calendarId: string, seriesId: string, zone: string | undefined, changes: SingleChange[]) {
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
      if (!target || target.status === 'cancelled') {
        notKept.push({ ...outcome, reason: 'the series no longer has one entry on that date' });
        continue;
      }
      // Only times, deletions and plain text are written back: guests, reminders and other details are
      // nested or carry other people's replies, so they are reported for the person to redo instead.
      const left = change.edited.filter(field => !TEXT_FIELDS.has(field));
      if (change.deleted) {
        await calendar.events.delete({ calendarId, eventId: target.id!, sendUpdates: 'none' });
      } else {
        const requestBody: calendar_v3.Schema$Event = {
          ...(change.moved && !(sameInstant(target.start, change.entry.start) && sameInstant(target.end, change.entry.end))
            ? { start: change.entry.start, end: change.entry.end } : {}),
          ...Object.fromEntries(differingFields(change.entry, target).filter(field => TEXT_FIELDS.has(field) && change.edited.includes(field))
            .map(field => [field, (change.entry as Record<string, unknown>)[field] ?? ''])),
        };
        if (Object.keys(requestBody).length > 0) {
          await calendar.events.patch({ calendarId, eventId: target.id!, sendUpdates: 'none', requestBody });
        }
      }
      if (change.deleted || change.moved || left.length < change.edited.length) kept.push(outcome);
      if (left.length > 0) notKept.push({ ...outcome, reason: `these details changed on that entry are not carried over: ${left.join(', ')}` });
    } catch (error) {
      notKept.push({ ...outcome, reason: describeRestoreError(error) });
    }
  }
  return { kept, notKept };
}

export class CalendarService {
  private oauth2Client!: OAuth2Client;
  private driveService?: DriveService;
  private initialized = false;

  /**
   * Initialize the Calendar service and all dependencies
   */
  public async initialize(): Promise<void> {
    try {
      const accountManager = getAccountManager();
      this.oauth2Client = await accountManager.getAuthClient();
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

      this.oauth2Client.setCredentials(tokenStatus.token);
      return google.calendar({ version: 'v3', auth: this.oauth2Client });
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
          this.oauth2Client.setCredentials(tokenStatus.token);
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
          this.oauth2Client.setCredentials(tokenStatus.token);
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
    let uploaded = false;
    try {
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
            uploaded = true;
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
    } catch (error) {
      // An earlier attachment is already in Drive: re-running the call would upload it again.
      if (uploaded) markAfterUpload(error);
      throw error;
    }
    return resolved;
  }

  /**
   * Runs the Calendar call for a request that uploaded attachments to Drive. If it fails, the
   * failure is marked as having written, so a token renewal never re-runs the whole tool call
   * and uploads the files a second time; the result says to check before trying again.
   */
  private async afterAttachmentUploads<T>(attachments: CreateEventAttachment[], run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (attachments.some(attachment => !attachment.driveFileId)) markAfterUpload(error);
      throw error;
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
      colorId: event.colorId || undefined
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
    const calendar = await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    // Resolved once, outside the insert's auth retry, so a retry never uploads twice.
    const eventAttachments = await this.resolveAttachmentsForInsert(email, attachments);

    return this.afterAttachmentUploads(attachments, () => this.handleCalendarOperation(email, async () => {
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
  async manageEvent({ email, eventId, action, comment, newTimes, calendarId, attachments = [], attendees, ...fields }: ManageEventParams): Promise<ManageEventResponse> {
    assertPathId(eventId, 'event_id');
    const calendar = await this.getCalendarClient(email);
    const targetCalendarId = assertPathId(calendarId || 'primary', 'calendar_id');

    // Resolved before the Calendar call and its retry, so that retry never uploads twice.
    const uploads = action === 'update_time' ? attachments : [];
    const uploadedFiles: UploadedFile[] = [];
    const newAttachments = await this.resolveAttachmentsForInsert(email, uploads, uploadedFiles);

    return this.afterAttachmentUploads(uploads, () => this.handleCalendarOperation(email, async () => {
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
          const responseStatus = action === 'accept' ? 'accepted' : 
                               action === 'decline' ? 'declined' : 
                               'tentative';

          // Preserve existing attendees, only update current user's response
          const existingAttendees = event.data.attendees || [];
          const userIndex = existingAttendees.findIndex(a => a.email?.toLowerCase() === email.toLowerCase());
          
          let updatedAttendees;
          if (userIndex >= 0) {
            // Update existing attendee's response
            updatedAttendees = existingAttendees.map((a, i) => 
              i === userIndex ? { ...a, responseStatus } : a
            );
          } else {
            // Add user as new attendee with their response
            updatedAttendees = [...existingAttendees, { email, responseStatus }];
          }

          // The guest list is written from the event as read, so it carries that version too.
          const { data: updatedEvent } = await calendar.events.patch({
            calendarId: targetCalendarId,
            eventId,
            sendUpdates: 'all',
            requestBody: {
              attendees: updatedAttendees
            }
          }, ifUnchanged(event.data.etag)).catch(refuseIfChanged([]));

          return {
            success: true,
            eventId,
            action,
            status: 'completed',
            htmlLink: updatedEvent.htmlLink || undefined
          };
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
          if (attendees) {
            // The list given is the new guest list; guests already on it keep their replies.
            const existing = event.data.attendees ?? [];
            changes.attendees = attendees.map(({ email: guest }) =>
              existing.find(a => a.email?.toLowerCase() === guest.toLowerCase()) ?? { email: guest });
          }
          if (newAttachments.length > 0) {
            changes.attachments = [...(event.data.attachments ?? []), ...newAttachments];
          }
          const readDependent = !!changes.attendees || !!changes.attachments;
          if (!hasNewTime && Object.keys(changes).length === 0) {
            throw new CalendarError(
              'Nothing to change',
              'INVALID_REQUEST',
              'Pass new_times or at least one event field (summary, description, location, attendees, attachments, recurrence, reminders, color_id, transparency)'
            );
          }

          // A new time for a whole series drops the person's changes to single entries of it; keep them.
          const series = event.data;
          // The zone counts too: the series repeats by its zone's clock, so a new zone re-keys its entries.
          const newZone = hasNewTime ? newTimes[0].start?.timeZone ?? series.start?.timeZone : series.start?.timeZone;
          const seriesTimeChanges = hasNewTime && !!series.recurrence?.length &&
            (!sameInstant(newTimes[0].start, series.start) || !sameInstant(newTimes[0].end, series.end) || newZone !== series.start?.timeZone);
          const singleChanges = seriesTimeChanges ? await readSingleChanges(calendar, targetCalendarId, series) : [];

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
          }, readDependent ? ifUnchanged(event.data.etag) : {}).catch(refuseIfChanged(uploadedFiles, markIfMayHaveRun));
          const { kept, notKept } = await restoreSingleChanges(calendar, targetCalendarId, eventId, updatedEvent.start?.timeZone ?? newZone ?? undefined, singleChanges);

          return {
            success: true,
            eventId,
            action,
            status: 'updated',
            htmlLink: updatedEvent.htmlLink || undefined,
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
}

const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{1,200}$/;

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
    const ids = uploadedFiles.flatMap(file => (file.id ? [file.id] : []));
    const named = ids.length === uploadedFiles.length;
    throw new CalendarError(
      !uploadedFiles.length
        ? 'The event changed while it was being edited, so the event was not changed.'
        : named
          ? `The event changed while it was being edited, so the event was not changed. Files were already uploaded to Drive and are not attached; their driveFileId values: ${ids.join(', ')}.`
          : `The event changed while it was being edited, so the event was not changed. ${uploadedFiles.length} file(s) were already uploaded to Drive and are not attached.`,
      'CONFLICT',
      !uploadedFiles.length
        ? 'Read the event again, then make the edit again.'
        : named
          ? 'Read the event again, then make the edit again, attaching these files by their driveFileId instead of uploading them again.'
          : 'Read the event again, find the uploaded files in Drive, then make the edit again attaching them by their driveFileId instead of uploading them again.'
    );
  };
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
