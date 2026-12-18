import {
  handleListWorkspaceAccounts,
  handleAuthenticateWorkspaceAccount,
  handleRemoveWorkspaceAccount
} from '../account-handlers.js';
import { baseSchema, baseMessage, recordSchema } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

export function registerAccount(register: RegisterTool): void {
  const message = 'Invalid account parameters';
  register('list_workspace_accounts', recordSchema, message, () => handleListWorkspaceAccounts());
  register('authenticate_workspace_account', recordSchema,
    message,
    handleAuthenticateWorkspaceAccount);
  register('remove_workspace_account', baseSchema, baseMessage, handleRemoveWorkspaceAccount);
}
