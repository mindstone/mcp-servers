import logger from './logger.js';
import { getAccountManager, initializeAccountModule } from '../modules/accounts/index.js';
import { initializeGmailModule } from '../modules/gmail/index.js';
import { initializeCalendarModule } from '../modules/calendar/index.js';
import { initializeDriveModule } from '../modules/drive/index.js';
import { initializeDocsModule } from '../modules/docs/index.js';
import { initializeCommentsModule } from '../modules/comments/index.js';
import { initializeSlidesModule } from '../modules/slides/index.js';
import { initializeSheetsModule } from '../modules/sheets/index.js';
import { initializeContactsModule } from '../modules/contacts/index.js';
import { initializeChatModule } from '../modules/chat/index.js';
import { initializeMeetModule } from '../modules/meet/index.js';
import { initializeTasksModule } from '../modules/tasks/index.js';
import { initializeFormsModule } from '../modules/forms/index.js';
import { registerGmailScopes } from '../modules/gmail/scopes.js';
import { registerCalendarScopes } from '../modules/calendar/scopes.js';
import { registerDriveScopes } from '../modules/drive/scopes.js';
import { registerDocsScopes } from '../modules/docs/scopes.js';
import { registerSlidesScopes } from '../modules/slides/scopes.js';
import { registerSheetsScopes } from '../modules/sheets/scopes.js';
import { registerChatScopes } from '../modules/chat/scopes.js';
import { registerMeetScopes } from '../modules/meet/scopes.js';
import { registerTasksScopes } from '../modules/tasks/scopes.js';
import { registerFormsScopes } from '../modules/forms/scopes.js';
import { CONTACTS_SCOPES } from '../modules/contacts/scopes.js';
import { scopeRegistry } from '../modules/tools/scope-registry.js';
import { applyDefaultGoogleRequestOptions } from './request-timeout.js';

// Function to register contacts scopes
function registerContactsScopes(): void {
  scopeRegistry.registerScope("contacts", CONTACTS_SCOPES.READONLY);
  scopeRegistry.registerScope("contacts", CONTACTS_SCOPES.CONTACTS);
  logger.info('Contacts scopes registered');
}

export async function initializeAllServices(): Promise<void> {
  try {
    applyDefaultGoogleRequestOptions();

    // Register all scopes first
    logger.info('Registering API scopes...');
    registerGmailScopes();
    registerCalendarScopes();
    registerDriveScopes();
    registerDocsScopes();
    registerSlidesScopes();
    registerSheetsScopes();
    registerContactsScopes();
    registerChatScopes();
    registerMeetScopes();
    registerTasksScopes();
    registerFormsScopes();
    logger.info('Tasks and Forms scopes registered');

    // Initialize account module first as other services depend on it
    logger.info('Initializing account module...');
    await initializeAccountModule();

    // Without the OAuth client the Google services cannot start; the server still runs, the
    // account list reports the mode, and every other tool returns the setup instructions.
    if (getAccountManager().authMode === 'unconfigured') {
      logger.warn('Google services not started: sign-in is not configured');
      return;
    }

    // Initialize remaining services in parallel
    logger.info('Initializing service modules in parallel...');
    const modulePromises = [
      initializeDriveModule().then(() => logger.info('Drive module initialized')),
      initializeDocsModule().then(() => logger.info('Docs module initialized')),
      initializeCommentsModule().then(() => logger.info('Comments module initialized')),
      initializeSlidesModule().then(() => logger.info('Slides module initialized')),
      initializeSheetsModule().then(() => logger.info('Sheets module initialized')),
      initializeGmailModule().then(() => logger.info('Gmail module initialized')),
      initializeCalendarModule().then(() => logger.info('Calendar module initialized')),
      initializeContactsModule().then(() => logger.info('Contacts module initialized')),
      initializeChatModule().then(() => logger.info('Chat module initialized')),
      initializeMeetModule().then(() => logger.info('Meet module initialized')),
      initializeTasksModule().then(() => logger.info('Tasks module initialized')),
      initializeFormsModule().then(() => logger.info('Forms module initialized')),
    ];

    await Promise.all(modulePromises);

    logger.info('All services initialized successfully');
  } catch (error) {
    logger.error('Failed to initialize services:', error);
    throw error;
  }
}
