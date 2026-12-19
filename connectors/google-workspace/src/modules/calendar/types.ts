/**
 * A Calendar attachment is a reference to a Drive file, not file content:
 * open it with the Drive tools by `fileId`. A provider attachment without a
 * `fileId` (a plain link) keeps its URL and gets no ID.
 */
export interface CalendarAttachmentReference {
  name: string;
  fileId?: string;
  fileUrl?: string;
  mimeType?: string;
}

export interface EventTime {
  dateTime?: string;
  date?: string;  // For all-day events (YYYY-MM-DD format)
  timeZone?: string;
}

export interface EventAttendee {
  email: string;
  responseStatus?: string;
}

export interface EventOrganizer {
  email: string;
  self: boolean;
}

export interface ConferenceEntryPoint {
  entryPointType?: string;
  uri?: string;
  label?: string;
}

export interface ConferenceData {
  entryPoints?: ConferenceEntryPoint[];
  conferenceId?: string;
}

export interface EventResponse {
  id: string;
  /** True only when this event or occurrence was deleted or cancelled; its other details may then be empty. */
  deleted?: boolean;
  summary: string;
  description?: string;
  location?: string;
  start: EventTime;
  end: EventTime;
  attendees?: EventAttendee[];
  organizer?: EventOrganizer;
  attachments?: CalendarAttachmentReference[];
  htmlLink?: string;
  hangoutLink?: string;
  conferenceData?: ConferenceData;
  /** Event color ID (1-11). See Google Calendar color palette. */
  colorId?: string;
  /** Changes whenever the event does; an edit of the guest list passes it as expected_etag. */
  etag?: string;
}

export interface GetEventsParams {
  email: string;
  query?: string;
  maxResults?: number;
  timeMin?: string;
  timeMax?: string;
  pageToken?: string;
  /** Calendar ID to read events from. Defaults to 'primary' (your own calendar). */
  calendarId?: string;
}

export interface EventReminder {
  method: 'popup' | 'email';
  minutes: number;
}

export interface EventReminders {
  useDefault?: boolean;
  overrides?: EventReminder[];
}

export interface CreateEventParams {
  email: string;
  summary: string;
  description?: string;
  location?: string;
  start: EventTime;
  end: EventTime;
  attendees?: {
    email: string;
  }[];
  attachments?: {
    driveFileId?: string;  // An existing Drive file, attached by its Drive link
    content?: string;      // Base64 content, uploaded to Drive first
    name: string;
    mimeType: string;
    size?: number;
  }[];
  /** Calendar ID to create event on. Defaults to 'primary' (your own calendar). */
  calendarId?: string;
  /** RRULE strings for recurring events (e.g., ["RRULE:FREQ=WEEKLY;COUNT=10"]) */
  recurrence?: string[];
  /** Reminder overrides or use calendar defaults */
  reminders?: EventReminders;
  /** Event color ID (1-11). See Google Calendar color palette. */
  colorId?: string;
  /** Event transparency: opaque (busy) or transparent (free). */
  transparency?: 'opaque' | 'transparent';
}

export interface CreateEventResponse {
  id: string;
  summary: string;
  htmlLink: string;
  /** Human-readable confirmation with day-of-week to help verify correct date (e.g., "Thursday, Jan 30, 2026 3:00 PM–4:00 PM (America/New_York)") */
  scheduledFor: string;
  attachments?: CalendarAttachmentReference[];
}

/** The fields 'update_time' changes besides the time: the same ones creating an event takes. */
export type EditableEventFields = Partial<Pick<CreateEventParams,
  'summary' | 'description' | 'location' | 'attendees' | 'attachments' | 'recurrence' | 'reminders' | 'colorId' | 'transparency'>>;

export interface ManageEventParams extends EditableEventFields {
  email: string;
  eventId: string;
  action: 'accept' | 'decline' | 'tentative' | 'propose_new_time' | 'update_time';
  comment?: string;
  newTimes?: {
    start: EventTime;
    end: EventTime;
  }[];
  /** Calendar holding the event (defaults to 'primary'). */
  calendarId?: string;
  /**
   * The event's etag as last read. With it, attendees replace the guest list (and a changed event is
   * refused); without it, attendees only add guests the event does not have yet.
   */
  expectedEtag?: string;
}

export interface ManageEventResponse {
  success: boolean;
  eventId: string;
  action: string;
  status: 'completed' | 'proposed' | 'updated';
  htmlLink?: string;
  proposedTimes?: {
    start: EventTime;
    end: EventTime;
  }[];
  /**
   * For an edit given attendees: the mode asked for, and what Google's reply to the write confirms.
   * Neither says whether invitation emails were delivered.
   */
  guests?: {
    /** add: no expected_etag, so only new guests were added; replace: the list given is the whole list. */
    mode: 'add' | 'replace';
    /** added / replaced: the reply confirms it; not_confirmed: Google accepted the edit but its reply does not show it; unchanged: nothing to add. */
    result: 'added' | 'replaced' | 'not_confirmed' | 'unchanged';
    /** New guests the reply lists. */
    confirmed?: string[];
    /** New guests sent but missing from the reply. */
    notConfirmed?: string[];
    note?: string;
  };
  /** After a series' time changed: the person's changes to single entries that were put back, by date. */
  singleEntryChangesKept?: { date: string; change: string }[];
  /** And those that could not be, with why: the reply must tell the person. */
  singleEntryChangesNotKept?: { date: string; change: string; reason?: string }[];
}

export interface DeleteEventParams {
  email: string;
  eventId: string;
  sendUpdates?: 'all' | 'externalOnly' | 'none';
  deletionScope?: 'entire_series' | 'this_and_following';
}

export class CalendarError extends Error implements CalendarError {
  code: string;
  details?: string;

  constructor(message: string, code: string, details?: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'CalendarError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Calendar item returned from calendarList.list API
 */
export interface CalendarListItem {
  /** Calendar ID (use this with calendarId parameter to read events) */
  id: string;
  /** Calendar display name */
  summary: string;
  /** True if this is the user's primary calendar */
  primary: boolean;
  /** Access role: owner, writer, reader, or freeBusyReader */
  accessRole: 'owner' | 'writer' | 'reader' | 'freeBusyReader';
  /** True if you can see event details (false = free/busy only) */
  canViewEvents: boolean;
}
