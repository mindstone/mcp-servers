import {
  handleListChatSpaces,
  handleListChatMessages,
  handleSendChatMessage
} from '../chat-handlers.js';
import { baseSchema, baseMessage } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

export function registerChat(register: RegisterTool): void {
  register('list_chat_spaces', baseSchema, baseMessage, handleListChatSpaces);
  register('list_chat_messages', baseSchema, baseMessage, handleListChatMessages);
  register('send_chat_message', baseSchema, baseMessage, handleSendChatMessage);
}
