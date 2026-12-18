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
import { aliased, emailShape, string, number, baseSchema, baseMessage } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const calendarEventSchema = aliased(z.object({
  ...emailShape,
  query: string.optional(),
  max_results: number.optional(),
  time_min: string.optional(),
  time_max: string.optional(),
  calendar_id: string.optional(),
}), { max_results: 'maxResults', time_min: 'timeMin', time_max: 'timeMax', calendar_id: 'calendarId' });

const emailEventIdSchema = aliased(z.object({
  ...emailShape,
  event_id: string,
  calendar_id: string.optional(),
}), { event_id: 'eventId', calendar_id: 'calendarId' });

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
  register('respond_to_workspace_calendar_event', baseSchema, baseMessage, handleManageWorkspaceCalendarEvent);
  register('create_workspace_calendar_event', baseSchema, baseMessage, handleCreateWorkspaceCalendarEvent);
  register('delete_workspace_calendar_event', emailEventIdSchema,
    'Missing required email or event_id parameter',
    handleDeleteWorkspaceCalendarEvent);
}
