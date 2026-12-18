import { z } from 'zod';
import {
  handleGetContacts,
  handleSearchContacts,
  handleCreateContact,
  handleUpdateContact
} from '../contacts-handlers.js';
import { aliased, emailShape, string, number, baseSchema, baseMessage } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const getContactsSchema = aliased(z.object({
  ...emailShape,
  person_fields: string,
  page_size: number.optional(),
  page_token: string.optional(),
}), { person_fields: 'personFields', page_size: 'pageSize', page_token: 'pageToken' });

export function registerContacts(register: RegisterTool): void {
  register('get_workspace_contacts', getContactsSchema,
    'Invalid contacts parameters. Required: email, person_fields',
    handleGetContacts);
  register('search_workspace_contacts', baseSchema, baseMessage, handleSearchContacts);
  register('create_workspace_contact', baseSchema, baseMessage, handleCreateContact);
  register('update_workspace_contact', baseSchema, baseMessage, handleUpdateContact);
}
