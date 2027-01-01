import { z } from 'zod';
import {
  handleGetCurrentTime,
  handleFindFreeSlots,
  handleListWorkspaceCalendars,
  handleListWorkspaceCalendarEvents,
  handleGetWorkspaceCalendarEvent,
  handleManageWorkspaceCalendarEvent,
  handleCreateWorkspaceCalendarEvent,
  handleDeleteWorkspaceCalendarEvent
} from '../calendar-handlers.js';
import { aliased, argumentFields, emailShape, string, number, baseSchema, baseMessage } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const calendarEventSchema = aliased(z.object({
  ...emailShape,
  query: string.optional(),
  max_results: number.optional(),
  time_min: string.optional(),
  time_max: string.optional(),
  calendar_id: string.optional(),
  page_token: string.optional(),
}), { max_results: 'maxResults', time_min: 'timeMin', time_max: 'timeMax', calendar_id: 'calendarId', page_token: 'pageToken' });

const emailEventIdSchema = aliased(z.object({
  ...emailShape,
  event_id: string,
  calendar_id: string.optional(),
}), { event_id: 'eventId', calendar_id: 'calendarId' });

/** The invitation reply takes only the actions it publishes; event edits go through manage_workspace_calendar_event. */
export const respondToEventSchema = z.object({
  ...emailShape,
  action: z.enum(['accept', 'decline', 'tentative', 'propose_new_time']),
});

const respondToEventMessage = (args: unknown) => {
  const fields = argumentFields(args);
  return fields && !respondToEventSchema.shape.action.validate(fields.action)
    ? 'Invalid invitation response - action must be one of: accept, decline, tentative, propose_new_time. To edit an event, use manage_workspace_calendar_event.'
    : baseMessage;
};

export function registerCalendar(register: RegisterTool): void {
  register('get_current_time', baseSchema, baseMessage, handleGetCurrentTime);
  register('find_free_slots', baseSchema, baseMessage, handleFindFreeSlots);
  register('list_workspace_calendars', baseSchema,
    'Invalid list calendars parameters - email must be a string or undefined',
    handleListWorkspaceCalendars);
  register('list_workspace_calendar_events', calendarEventSchema,
    'Invalid calendar event parameters',
    handleListWorkspaceCalendarEvents);
  register('get_workspace_calendar_event', emailEventIdSchema,
    'Missing required email or event_id parameter',
    handleGetWorkspaceCalendarEvent);
  register('manage_workspace_calendar_event', baseSchema, baseMessage, handleManageWorkspaceCalendarEvent);
  // Registered under the canonical name, so every alias that resolves here gets the same check.
  register('respond_to_workspace_calendar_event', respondToEventSchema, respondToEventMessage, handleManageWorkspaceCalendarEvent);
  register('create_workspace_calendar_event', baseSchema, baseMessage, handleCreateWorkspaceCalendarEvent);
  register('delete_workspace_calendar_event', emailEventIdSchema,
    'Missing required email or event_id parameter',
    handleDeleteWorkspaceCalendarEvent);
}
