import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { fileReadContext, type FileReadContext } from '../../file-read-context.js';
import { allTools } from '../definitions.js';
import { validateInput, type ValidationMessage } from '../input-schemas.js';
import { formatToolResult } from '../tool-result.js';
import { registerAccount } from './account.js';
import { registerGmail } from './gmail.js';
import { registerCalendar } from './calendar.js';
import { registerDrive } from './drive.js';
import { registerContacts } from './contacts.js';
import { registerDocs } from './docs.js';
import { registerSlides } from './slides.js';
import { registerSheets } from './sheets.js';
import { registerComments } from './comments.js';
import { registerChat } from './chat.js';
import { registerMeet } from './meet.js';
import { registerTasks } from './tasks.js';
import { registerForms } from './forms.js';

interface Registration {
  schema: z.ZodTypeAny;
  message: ValidationMessage;
  callback: (args: Record<string, unknown>, reads: FileReadContext) => Promise<CallToolResult>;
}

export type RegisterTool = <Args>(
  name: string,
  schema: z.ZodTypeAny,
  message: ValidationMessage,
  handler: (args: Args, reads?: FileReadContext) => unknown,
  mode?: 'reads' | 'deferred',
) => void;

export function createRegistrations(mcp: McpServer): Map<string, Registration> {
  const registrations = new Map<string, Registration>();
  const register: RegisterTool = (name, schema, message, handler, mode) => {
    const definition = allTools.find(tool => tool.name === name);
    if (!definition) throw new Error(`Missing definition for ${name}`);

    const entry: Registration = {
      schema,
      message,
      callback: async (args, reads) => {
        // Send validates inside its handler, after the reply and attachment checks.
        if (mode !== 'deferred') validateInput(entry.schema, entry.message, args);
        // The compatibility schema validates only; handlers receive the original normalized record.
        const result = mode === undefined
          ? await handler(args as Parameters<typeof handler>[0])
          : await handler(args as Parameters<typeof handler>[0], reads);
        return formatToolResult(result);
      },
    };
    // The custom call handler in server.ts dispatches through the registry, so the SDK callback is never called.
    mcp.registerTool(name, {
      description: definition.description,
      annotations: definition.annotations,
      _meta: definition._meta,
      inputSchema: entry.schema,
    }, (args, extra) => entry.callback(args as Record<string, unknown>, fileReadContext(mcp.server.getClientCapabilities(), extra)));
    registrations.set(name, entry);
  };

  registerAccount(register);
  registerGmail(register);
  registerCalendar(register);
  registerDrive(register);
  registerContacts(register);
  registerDocs(register);
  registerSlides(register);
  registerSheets(register);
  registerComments(register);
  registerChat(register);
  registerMeet(register);
  registerTasks(register);
  registerForms(register);
  return registrations;
}
