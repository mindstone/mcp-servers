import { z } from 'zod';
import {
  handleListForms,
  handleGetForm,
  handleListFormResponses,
  handleGetFormResponse
} from '../forms-handlers.js';
import { aliased, emailShape, string, number } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const listFormsSchema = aliased(z.object({
  ...emailShape,
  max_results: number.optional(),
  page_token: string.optional(),
  query: string.optional(),
}), { max_results: 'maxResults', page_token: 'pageToken' });

const getFormSchema = aliased(z.object({
  ...emailShape,
  form_id: string,
}), { form_id: 'formId' });

const listFormResponsesSchema = aliased(z.object({
  ...emailShape,
  form_id: string,
  max_results: number.optional(),
  page_token: string.optional(),
}), { form_id: 'formId', max_results: 'maxResults', page_token: 'pageToken' });

const getFormResponseSchema = aliased(z.object({
  ...emailShape,
  form_id: string,
  response_id: string,
}), { form_id: 'formId', response_id: 'responseId' });

export function registerForms(register: RegisterTool): void {
  register('list_forms', listFormsSchema,
    'Invalid list forms parameters. Optional: email, max_results, page_token, query.',
    handleListForms);
  register('get_form', getFormSchema, 'Invalid get form parameters. Required: form_id (string).', handleGetForm);
  register('list_form_responses', listFormResponsesSchema,
    'Invalid list form responses parameters. Required: form_id (string). Optional: max_results, page_token.',
    handleListFormResponses);
  register('get_form_response', getFormResponseSchema,
    'Invalid get form response parameters. Required: form_id (string), response_id (string).',
    handleGetFormResponse);
}
