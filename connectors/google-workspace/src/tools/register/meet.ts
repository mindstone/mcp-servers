import {
  handleListMeetConferenceRecords,
  handleListMeetTranscripts,
  handleGetMeetTranscriptEntries
} from '../meet-handlers.js';
import { baseSchema, baseMessage } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

export function registerMeet(register: RegisterTool): void {
  register('list_meet_conference_records', baseSchema, baseMessage, handleListMeetConferenceRecords);
  register('list_meet_transcripts', baseSchema, baseMessage, handleListMeetTranscripts);
  register('get_meet_transcript_entries', baseSchema, baseMessage, handleGetMeetTranscriptEntries);
}
