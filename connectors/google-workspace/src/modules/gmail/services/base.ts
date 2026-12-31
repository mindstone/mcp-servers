import { google } from 'googleapis';
import { BaseGoogleService } from '../../../services/base/BaseGoogleService.js';
import { describeApiError, isPassthroughGoogleError } from '../../../utils/apiError.js';
import {
  GetEmailsParams,
  SendEmailParams,
  SendEmailResponse,
  GetGmailSettingsParams,
  GetGmailSettingsResponse,
  UpdateVacationResponderParams,
  VacationResponderState,
  SendAsAlias,
  GmailError,
  GmailModuleConfig,
  GetEmailsResponse,
  DraftResponse,
  GetDraftsResponse,
  Label,
  GetLabelsResponse,
  GetLabelFiltersResponse,
  LabelFilter
} from '../types.js';
import { AttachmentIndexService } from '../../attachments/index-service.js';

import {
  ManageLabelParams,
  ManageLabelAssignmentParams,
  ManageLabelFilterParams
} from './label.js';
import { ManageDraftParams } from './draft.js';
import { EmailService } from './email.js';
import { SearchService } from './search.js';
import { DraftService } from './draft.js';
import { SettingsService } from './settings.js';
import { LabelService } from './label.js';
import { GmailAttachmentService } from './attachment.js';
import { runWithGmailClient } from './callClient.js';

/**
 * Gmail service implementation extending BaseGoogleService for common auth handling.
 */
export class GmailService extends BaseGoogleService<ReturnType<typeof google.gmail>> {
  private emailService: EmailService;
  private searchService: SearchService;
  private draftService: DraftService;
  private settingsService: SettingsService;
  private labelService: LabelService;
  private attachmentService: GmailAttachmentService;
  private initialized = false;
  
  constructor(config?: GmailModuleConfig) {
    super({ serviceName: 'Gmail', version: 'v1' });
    
    this.searchService = new SearchService();
    this.attachmentService = GmailAttachmentService.getInstance();
    this.emailService = new EmailService(this.searchService, this.attachmentService);
    this.draftService = new DraftService(this.attachmentService);
    this.settingsService = new SettingsService();
    this.labelService = new LabelService();
  }

  /**
   * Initialize the Gmail service
   */
  public async initialize(): Promise<void> {
    try {
      await super.initialize();
      this.initialized = true;
    } catch (error) {
      if (isPassthroughGoogleError(error)) throw error;
      throw new GmailError(
        'Failed to initialize Gmail service',
        'INIT_ERROR',
        describeApiError(error),
        error
      );
    }
  }

  /**
   * Ensures all services are properly initialized
   */
  private checkInitialized() {
    if (!this.initialized) {
      throw new GmailError(
        'Gmail service not initialized',
        'INIT_ERROR',
        'Please call init() before using the service'
      );
    }
  }

  /**
   * Gets an authenticated Gmail client for the specified account.
   */
  private async getGmailClient(email: string) {
    if (!this.initialized) {
      await this.initialize();
    }
    
    return this.getAuthenticatedClient(email, (auth) => google.gmail({ version: 'v1', auth }));
  }

  /** Runs one call with this account's client, which the services read for that call only. */
  private async withClient<T>(email: string, work: () => Promise<T>): Promise<T> {
    const client = await this.getGmailClient(email);
    return runWithGmailClient(client, work);
  }

  async getEmails(params: GetEmailsParams): Promise<GetEmailsResponse> {
    return this.withClient(params.email, () => this.emailService.getEmails(params));
  }

  async getReceivedWatchPage(email: string, maxResults: number) {
    const { users: { messages } } = await this.getGmailClient(email);
    const { data } = await messages.list({
      userId: 'me', q: '-in:drafts', maxResults, fields: 'messages(id),nextPageToken',
    });
    const page = await Promise.all((data.messages ?? []).map(async ({ id }) => {
      if (!id) throw new Error('Gmail returned a watch message without an ID.');
      const { data: message } = await messages.get({
        userId: 'me', id, format: 'metadata', metadataHeaders: ['Subject', 'From'],
        fields: 'id,threadId,labelIds,payload(headers)',
      });
      if (message.id !== id) throw new Error('Gmail returned an unexpected watch message ID.');
      const labels = message.labelIds ?? [];
      // Check message labels. A sent message can also be present in the inbox.
      if (labels.includes('DRAFT') || (labels.includes('SENT') && !labels.includes('INBOX'))) {
        return [];
      }
      const headers = message.payload?.headers;
      const subject = headers?.find(header => header.name?.toLowerCase() === 'subject')?.value ?? '';
      const from = headers?.find(header => header.name?.toLowerCase() === 'from')?.value;
      return [{
        id,
        threadId: message.threadId,
        subject,
        ...(from ? { from } : {}),
        ...(message.labelIds != null ? { labelIds: message.labelIds } : {}),
      }];
    }));
    return { emails: page.flat(), nextPageToken: data.nextPageToken ?? undefined };
  }

  async getMessage(email: string, messageId: string, additionalHeaders?: string[]) {
    return this.withClient(email, () => this.emailService.getMessage(email, messageId, additionalHeaders));
  }

  async getThread(email: string, threadId: string, options?: { maxMessages?: number; offset?: number; includeBody?: boolean }) {
    return this.withClient(email, () => this.emailService.getThread(email, threadId, options));
  }

  async sendEmail(params: SendEmailParams): Promise<SendEmailResponse> {
    return this.withClient(params.email, () => this.emailService.sendEmail(params));
  }

  async manageDraft(params: ManageDraftParams): Promise<DraftResponse | GetDraftsResponse | SendEmailResponse | void> {
    return this.withClient(params.email, () => this.draftService.manageDraft(params));
  }

  async getWorkspaceGmailSettings(params: GetGmailSettingsParams): Promise<GetGmailSettingsResponse> {
    return this.withClient(params.email, () => this.settingsService.getWorkspaceGmailSettings(params));
  }

  async updateVacationResponder(params: UpdateVacationResponderParams): Promise<VacationResponderState> {
    return this.withClient(params.email, () => this.settingsService.updateVacationResponder(params));
  }

  async listSendAs(params: GetGmailSettingsParams): Promise<{ sendAs: SendAsAlias[] }> {
    return this.withClient(params.email, () => this.settingsService.listSendAs(params));
  }

  // Consolidated Label Management Methods
  async manageLabel(params: ManageLabelParams): Promise<Label | GetLabelsResponse | void> {
    return this.withClient(params.email, () => this.labelService.manageLabel(params));
  }

  async manageLabelAssignment(params: ManageLabelAssignmentParams): Promise<void> {
    return this.withClient(params.email, () => this.labelService.manageLabelAssignment(params));
  }

  async manageLabelFilter(params: ManageLabelFilterParams): Promise<LabelFilter | GetLabelFiltersResponse | void> {
    return this.withClient(params.email, () => this.labelService.manageLabelFilter(params));
  }

  async trashMessage(email: string, messageId: string): Promise<void> {
    return this.withClient(email, () => this.emailService.trashMessage(email, messageId));
  }

  async untrashMessage(email: string, messageId: string): Promise<void> {
    return this.withClient(email, () => this.emailService.untrashMessage(email, messageId));
  }

  async getAttachment(email: string, messageId: string, filename: string) {
    return this.withClient(email, () => this.attachmentService.getAttachment(email, messageId, filename));
  }
}
