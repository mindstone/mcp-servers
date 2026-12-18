import { z } from 'zod';
import {
  handleReadPresentation,
  handleCreatePresentation,
  handleListSlides,
  handleGetSlide,
  handleExtractPresentationId,
  handleBatchUpdatePresentation,
  handleGetSlideThumbnail
} from '../slides-handlers.js';
import { aliased, emailShape, string, number, boolean, batchRequests, writeControl } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const readPresentationSchema = aliased(z.object({
  ...emailShape,
  presentation_id: string,
  max_chars: number.optional(),
  include_notes: boolean.optional(),
  return_json: boolean.optional(),
}), {
  presentation_id: 'presentationId',
  max_chars: 'maxChars',
  include_notes: 'includeNotes',
  return_json: 'returnJson',
});

const createPresentationSchema = z.object({
  ...emailShape,
  title: string,
});

const listSlidesSchema = aliased(z.object({
  ...emailShape,
  presentation_id: string,
  include_notes: boolean.optional(),
}), { presentation_id: 'presentationId', include_notes: 'includeNotes' });

const getSlideSchema = aliased(z.object({
  ...emailShape,
  presentation_id: string,
  slide_index: number.optional(),
  max_chars: number.optional(),
  return_json: boolean.optional(),
}), {
  presentation_id: 'presentationId',
  slide_index: 'slideIndex',
  max_chars: 'maxChars',
  return_json: 'returnJson',
});

const extractPresentationIdSchema = z.object({
  input: string,
});

const batchUpdatePresentationSchema = aliased(z.object({
  ...emailShape,
  presentation_id: string,
  requests: batchRequests,
  write_control: writeControl.optional(),
  return_json: boolean.optional(),
}), { presentation_id: 'presentationId', write_control: 'writeControl', return_json: 'returnJson' });

const getSlideThumbnailSchema = aliased(z.object({
  ...emailShape,
  presentation_id: string,
  slide_id: string,
  thumbnail_size: z.enum(['SMALL', 'MEDIUM', 'LARGE']).optional(),
}), { presentation_id: 'presentationId', slide_id: 'slideId', thumbnail_size: 'thumbnailSize' });

export function registerSlides(register: RegisterTool): void {
  register('read_workspace_presentation', readPresentationSchema,
    'Invalid read presentation parameters. Required: email, presentation_id',
    handleReadPresentation);
  register('create_workspace_presentation', createPresentationSchema,
    'Invalid create presentation parameters. Required: email, title',
    handleCreatePresentation);
  register('list_workspace_presentation_slides', listSlidesSchema,
    'Invalid list slides parameters. Required: email, presentation_id',
    handleListSlides);
  register('get_workspace_slide', getSlideSchema,
    'Invalid get slide parameters. Required: email, presentation_id',
    handleGetSlide);
  register('extract_workspace_presentation_id', extractPresentationIdSchema,
    'Invalid extract presentation ID parameters. Required: input',
    handleExtractPresentationId);
  register('batch_update_workspace_presentation', batchUpdatePresentationSchema,
    'Invalid batch update presentation parameters. Required: presentation_id, requests (non-empty array of objects)',
    handleBatchUpdatePresentation);
  register('get_workspace_slide_thumbnail', getSlideThumbnailSchema,
    'Invalid get slide thumbnail parameters. Required: presentation_id, slide_id',
    handleGetSlideThumbnail);
}
