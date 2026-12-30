import type { z } from 'zod';
import logger from '../utils/logger.js';
import { hasPendingRenewalSave, refreshTokenForAccount, RefreshTransientError } from '../modules/accounts/oauth.js';
import { deriveHubSpotAccountHash } from '../utils/accountHash.js';
import { summariseHubSpotApiError } from '../utils/error-parser.js';
import { readHubSpotResponse, type HubSpotResponseSpec } from './response-parsing.js';
import {
  HubSpotResponses,
  NoContentResponse,
  graphQLResponseSpec,
  type BlogPost,
  type BlogSettings,
  type CrmObject,
  type GraphQLResponse,
  type HubSpotReply,
  type HubSpotFile,
  type ListResponse,
  type PropertyGroup,
  type PropertyResponse,
  type SiteSearchResponse,
  type WorkflowDetail,
  type WorkflowSummary,
} from './response-schemas.js';

export type {
  AssociationLabel,
  BlogPost,
  BlogSettings,
  CrmObject,
  GraphQLResponse,
  HubSpotFile,
  ListResponse,
  PropertyGroup,
  PropertyResponse,
  SiteSearchResponse,
  WorkflowDetail,
  WorkflowSummary,
} from './response-schemas.js';

const HUBSPOT_API_BASE = 'https://api.hubapi.com';
const MAX_HUBSPOT_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_HUBSPOT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Central registry of HubSpot API path prefixes, one per product family.
 *
 * HubSpot is migrating from numeric API versions (/crm/v3/...) to date-based
 * versions (/crm/objects/2026-03/...). Note the version segment MOVES — after
 * the product name today, after the resource family in the date-based layout —
 * so a prefix constant per family (not a bare version string) is what makes
 * the future migration a one-line edit per family instead of a sweep across
 * every call site. See:
 * https://developers.hubspot.com/docs/developer-tooling/platform/versioning
 */
export const HUBSPOT_API_PREFIXES = {
  crmObjects: '/crm/v3/objects',
  crmProperties: '/crm/v3/properties',
  crmOwners: '/crm/v3/owners',
  crmPipelines: '/crm/v3/pipelines',
  crmLists: '/crm/v3/lists',
  crmAssociationsV4: '/crm/v4/associations',
  crmObjectsV4: '/crm/v4/objects',
  automationFlows: '/automation/v4/flows',
  marketingForms: '/marketing/v3/forms',
  marketingEmails: '/marketing/v3/emails',
  marketingEmailPublish: '/marketing/emails/2026-09',
  analyticsReports: '/analytics/v2/reports',
  formSubmissions: '/form-integrations/v1/submissions/forms',
  cmsBlogSettings: '/cms/v3/blog-settings/settings',
  cmsBlogPosts: '/cms/v3/blogs/posts',
  cmsSiteSearch: '/cms/v3/site-search/search',
  files: '/files/v3/files',
  conversations: '/conversations/v3/conversations',
  conversationThreads: '/conversations/v3/conversations/threads',
  oauthV1: '/oauth/v1',
  graphqlCollector: '/collector/graphql',
} as const;

// Buffer time before expiration to trigger refresh (5 minutes)
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

// FOX-3354 widened the association-tool input schemas to accept arbitrary
// HubSpot object types (custom objects like '2-12345' or 'p_widgets'),
// removing the enum constraint that previously prevented '/' or '?' from
// reaching path interpolation. These validators enforce the safe shape at
// the API-client boundary so a tool input with embedded path or query
// characters can no longer re-route the authenticated request.
// Pair every validator with pathSegment on the same segment — both
// the assertion (semantic safety) and the encoding (escape-channel safety)
// are required for defense in depth.
const HUBSPOT_OBJECT_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const HUBSPOT_OBJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const HUBSPOT_ASSOCIATION_TYPE_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * Encodes one value as a single URL path segment, so an ID can never change
 * which endpoint or record a request reaches. encodeURIComponent alone is not
 * enough: URL parsing still treats `.` and `..` (and their %2E forms) as
 * directory steps, so those and the empty string are refused. Every value
 * interpolated into a request path goes through this.
 */
export function pathSegment(value: string | number): string {
  const text = String(value);
  if (text === '' || text === '.' || text === '..') {
    throw new Error(`INVALID_ARGUMENTS: HubSpot path value ${JSON.stringify(text)} is not a valid ID`);
  }
  return encodeURIComponent(text);
}

export function assertHubSpotObjectType(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !HUBSPOT_OBJECT_TYPE_RE.test(value)) {
    throw new Error(
      `INVALID_ARGUMENTS: HubSpot ${field} must match ${HUBSPOT_OBJECT_TYPE_RE.source}`
    );
  }
}

export function assertHubSpotObjectId(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !HUBSPOT_OBJECT_ID_RE.test(value)) {
    throw new Error(
      `INVALID_ARGUMENTS: HubSpot ${field} must match ${HUBSPOT_OBJECT_ID_RE.source}`
    );
  }
}

export function assertHubSpotAssociationType(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !HUBSPOT_ASSOCIATION_TYPE_RE.test(value)) {
    throw new Error(
      `INVALID_ARGUMENTS: HubSpot associationType must match ${HUBSPOT_ASSOCIATION_TYPE_RE.source}`
    );
  }
}

export function resolveHubSpotRequestTimeoutMs(envValue = process.env.HUBSPOT_REQUEST_TIMEOUT_MS): number {
  if (!envValue || envValue.trim().length === 0) {
    return DEFAULT_HUBSPOT_REQUEST_TIMEOUT_MS;
  }

  if (!/^\d+$/.test(envValue)) {
    throw new Error(
      `Invalid HUBSPOT_REQUEST_TIMEOUT_MS: "${envValue}". ` +
      `Expected a positive integer in milliseconds (max ${MAX_HUBSPOT_REQUEST_TIMEOUT_MS}).`
    );
  }

  const parsed = Number(envValue);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid HUBSPOT_REQUEST_TIMEOUT_MS: "${envValue}". ` +
      `Expected a positive integer in milliseconds (max ${MAX_HUBSPOT_REQUEST_TIMEOUT_MS}).`
    );
  }

  if (parsed > MAX_HUBSPOT_REQUEST_TIMEOUT_MS) {
    throw new Error(
      `Invalid HUBSPOT_REQUEST_TIMEOUT_MS: "${envValue}". ` +
      `Must be less than or equal to ${MAX_HUBSPOT_REQUEST_TIMEOUT_MS} (5 minutes).`
    );
  }

  return parsed;
}

export function composeHubSpotRequestSignal(
  callerSignal?: AbortSignal,
  envValue = process.env.HUBSPOT_REQUEST_TIMEOUT_MS
): AbortSignal {
  const timeoutMs = resolveHubSpotRequestTimeoutMs(envValue);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue || headerValue.trim().length === 0) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }

  const asDateMs = Date.parse(trimmed);
  if (!Number.isNaN(asDateMs)) {
    return Math.max(0, Math.ceil((asDateMs - Date.now()) / 1000));
  }

  return undefined;
}

function readRetryAfterHeader(headers: Headers): string | null {
  return headers.get('retry-after') ?? headers.get('Retry-After');
}

export interface HubSpotTokenData {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  token_type?: string;
  hub_id?: number;
  user?: string;
  grantedScopes?: string[];
  schemaVersion?: number;
}

export interface HubSpotAccount {
  email: string;
  hubId: number;
  portalId?: number;
}

export interface SearchFilter {
  propertyName: string;
  operator: string;
  value: string | string[];
}

export interface SearchRequest {
  filterGroups?: Array<{ filters: SearchFilter[] }>;
  sorts?: Array<{ propertyName: string; direction: 'ASCENDING' | 'DESCENDING' }>;
  query?: string;
  properties?: string[];
  limit?: number;
  after?: string;
}

export interface AssociationSpec {
  associationCategory: 'HUBSPOT_DEFINED' | 'USER_DEFINED';
  associationTypeId: number;
}

// v4 Workflow request types (BETA API)
export interface WorkflowActionInput {
  actionTypeId: string;
  fields?: Record<string, unknown>;
  connection?: {
    nextActionId?: string;
    edgeType?: string;
  };
}

export interface CreateWorkflowRequest {
  name: string;
  type: string;
  actions?: WorkflowActionInput[];
  enrollmentCriteria?: Record<string, unknown>;
}

export interface UpdateWorkflowRequest {
  name?: string;
  actions?: WorkflowActionInput[];
  enrollmentCriteria?: Record<string, unknown>;
  isEnabled?: boolean;
}

export interface PropertyOption {
  label: string;
  value: string;
  description?: string;
  displayOrder?: number;
  hidden?: boolean;
}

export interface CreatePropertyRequest {
  name: string;
  label: string;
  type: string;
  fieldType: string;
  groupName: string;
  description?: string;
  options?: PropertyOption[];
}

export interface UpdatePropertyRequest {
  label?: string;
  description?: string;
  options?: PropertyOption[];
}

export interface CreatePropertyGroupRequest {
  name: string;
  label: string;
  displayOrder?: number;
}

export interface CreateBlogPostRequest {
  contentGroupId: string;
  name: string;
  htmlTitle?: string;
  postBody?: string;
  slug?: string;
  metaDescription?: string;
  state?: string;
  language?: string;
  publishDate?: string;
}

export interface UpdateBlogPostRequest {
  name?: string;
  htmlTitle?: string;
  postBody?: string;
  slug?: string;
  metaDescription?: string;
  state?: string;
  language?: string;
  publishDate?: string;
  archivedInDashboard?: boolean;
}

export class HubSpotApiError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public details?: unknown,
    public readonly requestId?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'HubSpotApiError';
  }
}

export class HubSpotAuthRequiredError extends Error {
  constructor(
    public readonly reason: 'token_missing' | 'missing_refresh_token' | 'refresh_disabled' | 'invalid_grant',
    public readonly cause?: unknown,
  ) {
    super(`HubSpot authentication required (${reason})`);
    this.name = 'HubSpotAuthRequiredError';
  }
}

export class HubSpotWriteOutcomeUnknownError extends Error {
  constructor() {
    super('HubSpot did not confirm the write outcome');
    this.name = 'HubSpotWriteOutcomeUnknownError';
  }
}

interface HubSpotRequestOptions {
  signal?: AbortSignal;
  singleWrite?: boolean;
  expectedStatus?: number;
}

type ConversationMessageWrite =
  | { type: 'COMMENT'; text: string; attachments: Array<{ type: 'FILE'; fileId: string }> }
  | {
    type: 'MESSAGE';
    text: string;
    subject: string;
    senderActorId: string;
    channelId: '1002';
    channelAccountId: string;
    recipients: [{
      actorId: string;
      recipientField: 'TO';
      deliveryIdentifiers: [{ type: 'HS_EMAIL_ADDRESS'; value: string }];
    }];
    attachments: Array<{ type: 'FILE'; fileId: string }>;
  };

export type ConversationThreadChange =
  | { operation: 'close' | 'reopen' | 'archive' | 'restore' | 'unassign' }
  | { operation: 'assign'; assigneeActorId: string };

export class HubSpotClient {
  private accessToken: string;
  private accessTokenRejected = false;

  constructor(accessToken: string, readonly accountKey?: string) {
    this.accessToken = accessToken;
  }

  /**
   * The access token legitimately appears in a few request paths (HubSpot's
   * token-info endpoint is addressed BY token). It must never reach logs or
   * structured error summaries, so every endpoint string that gets recorded,
   * and every failed reply body the error keeps, goes through this first.
   */
  private redactAccessToken(text: string): string {
    return this.accessToken ? text.split(this.accessToken).join('[REDACTED]') : text;
  }

  /**
   * The one network path for every HubSpot API call: the shared timeout and
   * caller-abort signal, the non-2xx error mapping, and reply parsing against
   * `spec`. Whether a bodiless (204 or empty) reply is accepted depends on
   * `spec`: NoContentResponse (void methods) and the workflow-enrollment spec
   * (an undocumented reply, treated as an acknowledgement) accept one; every
   * other spec rejects it.
   */
  private async send<T>(
    method: string,
    endpoint: string,
    spec: HubSpotResponseSpec<T>,
    payload: { contentType: string; body?: BodyInit },
    options?: HubSpotRequestOptions,
  ): Promise<T> {
    const url = `${HUBSPOT_API_BASE}${endpoint}`;
    const signal = composeHubSpotRequestSignal(options?.signal);
    const logSafeEndpoint = this.redactAccessToken(endpoint);

    logger.debug(`HubSpot API ${method} ${logSafeEndpoint}`);

    signal.throwIfAborted();
    const reply = fetch(url, {
      method,
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Content-Type': payload.contentType,
      },
      body: payload.body,
      signal,
      ...(options?.singleWrite ? { redirect: 'error' } : {}),
    }).then(response => this.readResponse(response, method, logSafeEndpoint, spec, options));

    if (!options?.singleWrite) return reply;
    return reply.catch((error: unknown) => {
      // A request timeout may come from an intermediary after a write was forwarded.
      if (error instanceof HubSpotApiError && error.statusCode >= 400 && error.statusCode < 500 &&
          error.statusCode !== 408) throw error;
      throw new HubSpotWriteOutcomeUnknownError();
    });
  }

  private async readResponse<T>(
    response: Response,
    method: string,
    logSafeEndpoint: string,
    spec: HubSpotResponseSpec<T>,
    options?: HubSpotRequestOptions,
  ): Promise<T> {
    if (!response.ok) {
      if (response.status === 401) this.accessTokenRejected = true;
      // A failed reply can echo the token (the token-info path carries it), and
      // the error keeps the body, so the token is redacted before parsing.
      const errorText = this.redactAccessToken(await response.text().catch((error: unknown) => {
        // Keep the HTTP status even if its body is lost; send classifies the outcome.
        if (options?.singleWrite && response.status >= 400 && response.status < 500) return '';
        throw error;
      }));
      let errorDetails: unknown = errorText;
      try {
        errorDetails = JSON.parse(errorText);
      } catch {
        // Leave as text for non-JSON error bodies
      }
      const rawRequestId =
        response.headers.get('x-hubspot-correlation-id') ||
        response.headers.get('x-hubspot-request-id') ||
        response.headers.get('x-request-id') ||
        undefined;
      const requestId = rawRequestId === undefined ? undefined : this.redactAccessToken(rawRequestId);
      const retryAfterSeconds =
        response.status === 429
          ? parseRetryAfterSeconds(readRetryAfterHeader(response.headers))
          : undefined;
      const errorSummary = summariseHubSpotApiError(
        { statusCode: response.status, details: errorDetails, requestId, retryAfterSeconds },
        { operation: `${method} ${logSafeEndpoint}` },
      );
      
      logger.error(
        { ...errorSummary },
        'hubspot_api_error',
      );
      throw new HubSpotApiError(
        `HubSpot API error: ${response.status}`,
        response.status,
        errorDetails,
        requestId,
        retryAfterSeconds,
      );
    }

    if (options?.expectedStatus !== undefined && response.status !== options.expectedStatus) {
      throw new HubSpotWriteOutcomeUnknownError();
    }
    return readHubSpotResponse(response, spec, `${method} ${spec.label}`);
  }

  private async request<T>(
    method: string,
    endpoint: string,
    spec: HubSpotResponseSpec<T>,
    body?: unknown,
    options?: HubSpotRequestOptions
  ): Promise<T> {
    return this.send(
      method,
      endpoint,
      spec,
      { contentType: 'application/json', body: body ? JSON.stringify(body) : undefined },
      options,
    );
  }

  get rejectedAccessToken(): string | undefined {
    return this.accessTokenRejected ? this.accessToken : undefined;
  }

  /**
   * Opaque in-process cache key for per-token memoisation (e.g. the
   * sales-email-read scope check). It changes on every token rotation and
   * reconnect, so a cached per-token fact cannot outlive the credential it
   * describes. Never log this value or include it in a tool result.
   */
  get tokenCacheKey(): string {
    return this.accessToken;
  }

  // HubSpot's token-info endpoint is addressed by the token itself, so the
  // secret sits in the request path. The wire format is HubSpot's choice, but
  // redactAccessToken keeps it out of every log line and error summary.
  async getTokenInfo(signal?: AbortSignal): Promise<HubSpotReply<'tokenInfo'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.oauthV1}/access-tokens/${this.accessToken}`, HubSpotResponses.tokenInfo, undefined, { signal });
  }

  // Generic CRUD operations for any object type. objectType/objectId reach
  // path interpolation, so every method validates the safe shape AND encodes
  // the segment (same assertion+encoding pairing as the association methods).
  async createObject(objectType: string, properties: Record<string, string>): Promise<CrmObject> {
    assertHubSpotObjectType(objectType, 'objectType');
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}`, HubSpotResponses.crmObject, { properties });
  }

  async listCustomSchemas() {
    return this.request('GET', '/crm/v3/schemas', HubSpotResponses.customSchemas);
  }

  async getObject(
    objectType: string,
    objectId: string,
    properties?: string[],
    associations?: string[],
    propertiesWithHistory?: string[]
  ): Promise<CrmObject> {
    assertHubSpotObjectType(objectType, 'objectType');
    assertHubSpotObjectId(objectId, 'objectId');
    const search = new URLSearchParams();
    if (properties && properties.length > 0) search.set('properties', properties.join(','));
    if (propertiesWithHistory?.length) search.set('propertiesWithHistory', propertiesWithHistory.join(','));
    if (associations && associations.length > 0) search.set('associations', associations.join(','));
    const qs = search.toString();
    const suffix = qs ? `?${qs}` : '';
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/${pathSegment(objectId)}${suffix}`, HubSpotResponses.crmObject);
  }

  async updateObject(objectType: string, objectId: string, properties: Record<string, string>): Promise<CrmObject> {
    assertHubSpotObjectType(objectType, 'objectType');
    assertHubSpotObjectId(objectId, 'objectId');
    return this.request('PATCH', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/${pathSegment(objectId)}`, HubSpotResponses.crmObject, { properties });
  }

  async deleteObject(objectType: string, objectId: string): Promise<void> {
    assertHubSpotObjectType(objectType, 'objectType');
    assertHubSpotObjectId(objectId, 'objectId');
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/${pathSegment(objectId)}`, NoContentResponse);
  }

  async listObjects(objectType: string, limit = 10, after?: string, properties?: string[]): Promise<ListResponse<CrmObject>> {
    assertHubSpotObjectType(objectType, 'objectType');
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    if (properties) params.set('properties', properties.join(','));

    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}?${params.toString()}`, HubSpotResponses.crmObjectList);
  }

  async searchObjects(objectType: string, searchRequest: SearchRequest): Promise<ListResponse<CrmObject>> {
    assertHubSpotObjectType(objectType, 'objectType');
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/search`, HubSpotResponses.crmObjectList, searchRequest);
  }

  // Batch operations
  async batchCreateObjects(objectType: string, inputs: Array<{ properties: Record<string, string> }>): Promise<HubSpotReply<'crmObjectBatch'>> {
    assertHubSpotObjectType(objectType, 'objectType');
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/batch/create`, HubSpotResponses.crmObjectBatch, { inputs });
  }

  async batchUpdateObjects(objectType: string, inputs: Array<{ id: string; properties: Record<string, string> }>): Promise<HubSpotReply<'crmObjectBatch'>> {
    assertHubSpotObjectType(objectType, 'objectType');
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}/batch/update`, HubSpotResponses.crmObjectBatch, { inputs });
  }

  // Associations
  async createAssociation(
    fromObjectType: string,
    fromObjectId: string,
    toObjectType: string,
    toObjectId: string,
    associationType: string
  ): Promise<void> {
    assertHubSpotObjectType(fromObjectType, 'fromObjectType');
    assertHubSpotObjectId(fromObjectId, 'fromObjectId');
    assertHubSpotObjectType(toObjectType, 'toObjectType');
    assertHubSpotObjectId(toObjectId, 'toObjectId');
    assertHubSpotAssociationType(associationType);
    await this.request(
      'PUT',
      `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(fromObjectType)}/${pathSegment(fromObjectId)}/associations/${pathSegment(toObjectType)}/${pathSegment(toObjectId)}/${pathSegment(associationType)}`, NoContentResponse
    );
  }

  async getAssociations(
    fromObjectType: string,
    fromObjectId: string,
    toObjectType: string
  ): Promise<HubSpotReply<'associations'>> {
    assertHubSpotObjectType(fromObjectType, 'fromObjectType');
    assertHubSpotObjectId(fromObjectId, 'fromObjectId');
    assertHubSpotObjectType(toObjectType, 'toObjectType');
    return this.request(
      'GET',
      `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(fromObjectType)}/${pathSegment(fromObjectId)}/associations/${pathSegment(toObjectType)}`, HubSpotResponses.associations
    );
  }

  async deleteAssociation(
    fromObjectType: string,
    fromObjectId: string,
    toObjectType: string,
    toObjectId: string,
    associationType: string
  ): Promise<void> {
    assertHubSpotObjectType(fromObjectType, 'fromObjectType');
    assertHubSpotObjectId(fromObjectId, 'fromObjectId');
    assertHubSpotObjectType(toObjectType, 'toObjectType');
    assertHubSpotObjectId(toObjectId, 'toObjectId');
    assertHubSpotAssociationType(associationType);
    await this.request(
      'DELETE',
      `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(fromObjectType)}/${pathSegment(fromObjectId)}/associations/${pathSegment(toObjectType)}/${pathSegment(toObjectId)}/${pathSegment(associationType)}`, NoContentResponse
    );
  }

  // v4 Associations (labeled associations)
  async listAssociationLabels(
    fromObjectType: string,
    toObjectType: string
  ): Promise<HubSpotReply<'associationLabels'>> {
    assertHubSpotObjectType(fromObjectType, 'fromObjectType');
    assertHubSpotObjectType(toObjectType, 'toObjectType');
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmAssociationsV4}/${pathSegment(fromObjectType)}/${pathSegment(toObjectType)}/labels`, HubSpotResponses.associationLabels);
  }

  async createLabeledAssociation(
    fromObjectType: string,
    fromObjectId: string,
    toObjectType: string,
    toObjectId: string,
    associations: AssociationSpec[]
  ): Promise<HubSpotReply<'labeledAssociation'>> {
    assertHubSpotObjectType(fromObjectType, 'fromObjectType');
    assertHubSpotObjectId(fromObjectId, 'fromObjectId');
    assertHubSpotObjectType(toObjectType, 'toObjectType');
    assertHubSpotObjectId(toObjectId, 'toObjectId');
    return this.request(
      'PUT',
      `${HUBSPOT_API_PREFIXES.crmObjectsV4}/${pathSegment(fromObjectType)}/${pathSegment(fromObjectId)}/associations/${pathSegment(toObjectType)}/${pathSegment(toObjectId)}`, HubSpotResponses.labeledAssociation,
      associations
    );
  }

  // v4 Workflows (BETA)
  async listWorkflows(limit?: number): Promise<ListResponse<WorkflowSummary>> {
    const params = new URLSearchParams();
    if (limit) params.set('limit', String(limit));
    const query = params.toString();
    return this.request('GET', `${HUBSPOT_API_PREFIXES.automationFlows}${query ? `?${query}` : ''}`, HubSpotResponses.workflowList);
  }

  async getWorkflow(flowId: string): Promise<WorkflowDetail> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.automationFlows}/${pathSegment(flowId)}`, HubSpotResponses.workflow);
  }

  async createWorkflow(data: CreateWorkflowRequest): Promise<WorkflowDetail> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.automationFlows}`, HubSpotResponses.workflow, data);
  }

  async updateWorkflow(flowId: string, data: UpdateWorkflowRequest): Promise<WorkflowDetail> {
    return this.request('PUT', `${HUBSPOT_API_PREFIXES.automationFlows}/${pathSegment(flowId)}`, HubSpotResponses.workflow, data);
  }

  async deleteWorkflow(flowId: string): Promise<void> {
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.automationFlows}/${pathSegment(flowId)}`, NoContentResponse);
  }

  async enrollInWorkflow(flowId: string, objectIds: string[], objectType = 'contacts'): Promise<HubSpotReply<'workflowEnrollment'>> {
    return this.request(
      'POST',
      `${HUBSPOT_API_PREFIXES.automationFlows}/${pathSegment(flowId)}/enrollments/${pathSegment(objectType)}`, HubSpotResponses.workflowEnrollment,
      {
        inputs: objectIds.map(id => ({ id }))
      }
    );
  }

  // Properties
  async listProperties(objectType: string): Promise<HubSpotReply<'propertyList'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}`, HubSpotResponses.propertyList);
  }

  async getProperty(objectType: string, propertyName: string): Promise<PropertyResponse> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}/${pathSegment(propertyName)}`, HubSpotResponses.property);
  }

  async createProperty(objectType: string, data: CreatePropertyRequest): Promise<PropertyResponse> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}`, HubSpotResponses.property, data);
  }

  async updateProperty(objectType: string, propertyName: string, data: UpdatePropertyRequest): Promise<PropertyResponse> {
    return this.request('PATCH', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}/${pathSegment(propertyName)}`, HubSpotResponses.property, data);
  }

  async deleteProperty(objectType: string, propertyName: string): Promise<void> {
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}/${pathSegment(propertyName)}`, NoContentResponse);
  }

  async listPropertyGroups(objectType: string): Promise<HubSpotReply<'propertyGroupList'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}/groups`, HubSpotResponses.propertyGroupList);
  }

  async createPropertyGroup(objectType: string, data: CreatePropertyGroupRequest): Promise<PropertyGroup> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmProperties}/${pathSegment(objectType)}/groups`, HubSpotResponses.propertyGroup, data);
  }

  // Owners
  async listOwners(limit = 100, after?: string, email?: string): Promise<HubSpotReply<'ownerList'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    if (email) params.set('email', email);
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmOwners}?${params.toString()}`, HubSpotResponses.ownerList);
  }

  async getOwner(ownerId: string): Promise<HubSpotReply<'owner'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmOwners}/${pathSegment(ownerId)}`, HubSpotResponses.owner);
  }

  // Pipelines
  async listPipelines(objectType: string): Promise<HubSpotReply<'pipelineList'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmPipelines}/${pathSegment(objectType)}`, HubSpotResponses.pipelineList);
  }

  async getPipeline(objectType: string, pipelineId: string): Promise<HubSpotReply<'pipeline'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmPipelines}/${pathSegment(objectType)}/${pathSegment(pipelineId)}`, HubSpotResponses.pipeline);
  }

  // Engagements (calls, emails, meetings). engagementType is always an
  // internal constant, but engagementId is tool input — validate and encode it
  // like every other caller-controlled path segment.
  async searchEngagements(engagementType: string, searchRequest: SearchRequest): Promise<ListResponse<CrmObject>> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(engagementType)}/search`, HubSpotResponses.crmObjectList, searchRequest);
  }

  async getEngagement(engagementType: string, engagementId: string, properties?: string[]): Promise<CrmObject> {
    assertHubSpotObjectId(engagementId, 'engagementId');
    const params = new URLSearchParams();
    if (properties) params.set('properties', properties.join(','));
    const query = params.size > 0 ? `?${params.toString()}` : '';
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(engagementType)}/${pathSegment(engagementId)}${query}`, HubSpotResponses.crmObject);
  }

  async createEngagement(engagementType: string, properties: Record<string, string>, associations?: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }>): Promise<CrmObject> {
    const body: { properties: Record<string, string>; associations?: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }> } = { properties };
    if (associations) {
      body.associations = associations;
    }
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(engagementType)}`, HubSpotResponses.crmObject, body);
  }

  async listEngagements(engagementType: string, limit = 10, after?: string, properties?: string[]): Promise<ListResponse<CrmObject>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    if (properties) params.set('properties', properties.join(','));
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(engagementType)}?${params.toString()}`, HubSpotResponses.crmObjectList);
  }

  // Create object with associations (for line items → deals)
  async createObjectWithAssociations(
    objectType: string,
    properties: Record<string, string>,
    associations?: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }>,
    options?: HubSpotRequestOptions,
  ): Promise<CrmObject> {
    assertHubSpotObjectType(objectType, 'objectType');
    const body: { properties: Record<string, string>; associations?: typeof associations } = { properties };
    if (associations && associations.length > 0) {
      body.associations = associations;
    }
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/${pathSegment(objectType)}`, HubSpotResponses.crmObject, body, options);
  }

  // Forms API - Marketing v3
  async listForms(limit = 20, after?: string, formTypes?: string[]): Promise<HubSpotReply<'formList'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    if (formTypes && formTypes.length > 0) params.set('formTypes', formTypes.join(','));
    return this.request('GET', `${HUBSPOT_API_PREFIXES.marketingForms}?${params.toString()}`, HubSpotResponses.formList);
  }

  async getForm(formId: string): Promise<HubSpotReply<'form'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.marketingForms}/${pathSegment(formId)}`, HubSpotResponses.form);
  }

  async getFormSubmissions(formGuid: string, limit = 20, after?: string): Promise<HubSpotReply<'formSubmissions'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    return this.request('GET', `${HUBSPOT_API_PREFIXES.formSubmissions}/${pathSegment(formGuid)}?${params.toString()}`, HubSpotResponses.formSubmissions);
  }

  // Analytics API v2 - Requires Marketing Hub
  async getAnalyticsReport(
    breakdownBy: string,
    timePeriod: string,
    startDate: string,
    endDate: string,
    limit?: number
  ): Promise<HubSpotReply<'analyticsReport'>> {
    const params = new URLSearchParams();
    params.set('start', startDate);
    params.set('end', endDate);
    if (limit) params.set('limit', String(limit));
    return this.request('GET', `${HUBSPOT_API_PREFIXES.analyticsReports}/${pathSegment(breakdownBy)}/${pathSegment(timePeriod)}?${params.toString()}`, HubSpotResponses.analyticsReport);
  }

  // Marketing Emails API v3
  async listMarketingEmails(limit = 20, after?: string): Promise<HubSpotReply<'marketingEmailList'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    return this.request('GET', `${HUBSPOT_API_PREFIXES.marketingEmails}?${params.toString()}`, HubSpotResponses.marketingEmailList);
  }

  async getMarketingEmail(emailId: string, signal?: AbortSignal, includeWorkflowNames = false): Promise<HubSpotReply<'marketingEmail'>> {
    const url = `${HUBSPOT_API_PREFIXES.marketingEmails}/${pathSegment(emailId)}${includeWorkflowNames ? '?workflowNames=true' : ''}`;
    return this.request('GET', url, HubSpotResponses.marketingEmail, undefined, { signal });
  }

  async publishMarketingEmail(emailId: string, signal?: AbortSignal): Promise<void> {
    await this.request('POST', `${HUBSPOT_API_PREFIXES.marketingEmailPublish}/${pathSegment(emailId)}/publish`,
      NoContentResponse, undefined, { signal, singleWrite: true, expectedStatus: 204 });
  }

  async saveMarketingDraft(emailId: string | undefined, body: object, signal?: AbortSignal) {
    const base = HUBSPOT_API_PREFIXES.marketingEmails;
    return this.request(emailId ? 'PATCH' : 'POST', emailId ? `${base}/${pathSegment(emailId)}` : base,
      HubSpotResponses.marketingEmail, body, { signal, singleWrite: true, expectedStatus: emailId ? 200 : 201 });
  }

  async deleteMarketingDraft(emailId: string, signal?: AbortSignal): Promise<void> {
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.marketingEmails}/${pathSegment(emailId)}`,
      NoContentResponse, undefined, { signal, singleWrite: true, expectedStatus: 204 });
  }

  async getEmailStatistics(
    startTimestamp?: string,
    endTimestamp?: string,
    emailIds?: string[]
  ): Promise<HubSpotReply<'emailStatistics'>> {
    const params = new URLSearchParams();
    if (startTimestamp) params.set('startTimestamp', startTimestamp);
    if (endTimestamp) params.set('endTimestamp', endTimestamp);
    if (emailIds && emailIds.length > 0) params.set('emailIds', emailIds.join(','));
    return this.request('GET', `${HUBSPOT_API_PREFIXES.marketingEmails}/statistics/list?${params.toString()}`, HubSpotResponses.emailStatistics);
  }

  // Lists/Segments API v3
  async listLists(limit = 20, after?: string): Promise<HubSpotReply<'lists'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmLists}?${params.toString()}`, HubSpotResponses.lists);
  }

  async getList(listId: string): Promise<HubSpotReply<'list'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmLists}/${pathSegment(listId)}`, HubSpotResponses.list);
  }

  async getListMembers(listId: string, limit = 100, after?: string): Promise<HubSpotReply<'listMembers'>> {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (after) params.set('after', after);
    return this.request('GET', `${HUBSPOT_API_PREFIXES.crmLists}/${pathSegment(listId)}/memberships?${params.toString()}`, HubSpotResponses.listMembers);
  }

  // List membership writes. Only MANUAL and SNAPSHOT lists accept membership
  // changes; DYNAMIC lists reject them (membership is computed from filters).
  // Body is a bare JSON array of record ID strings, per the v3 Lists API.
  async addListMembers(listId: string, recordIds: string[]): Promise<void> {
    assertHubSpotObjectId(listId, 'listId');
    for (const recordId of recordIds) assertHubSpotObjectId(recordId, 'recordId');
    await this.request('PUT', `${HUBSPOT_API_PREFIXES.crmLists}/${pathSegment(listId)}/memberships/add`, NoContentResponse, recordIds);
  }

  async removeListMembers(listId: string, recordIds: string[]): Promise<void> {
    assertHubSpotObjectId(listId, 'listId');
    for (const recordId of recordIds) assertHubSpotObjectId(recordId, 'recordId');
    await this.request('PUT', `${HUBSPOT_API_PREFIXES.crmLists}/${pathSegment(listId)}/memberships/remove`, NoContentResponse, recordIds);
  }

  // CMS Blog / Knowledge Base APIs
  async listBlogSettings(limit?: number, after?: string): Promise<ListResponse<BlogSettings>> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (after) params.set('after', after);
    const query = params.toString();
    return this.request('GET', `${HUBSPOT_API_PREFIXES.cmsBlogSettings}${query ? `?${query}` : ''}`, HubSpotResponses.blogSettingsList);
  }

  async listBlogPosts(
    contentGroupId?: string,
    limit?: number,
    after?: string,
    state?: string
  ): Promise<ListResponse<BlogPost>> {
    const params = new URLSearchParams();
    if (contentGroupId) params.set('contentGroupId', contentGroupId);
    if (limit !== undefined) params.set('limit', String(limit));
    if (after) params.set('after', after);
    if (state) params.set('state', state);
    const query = params.toString();
    return this.request('GET', `${HUBSPOT_API_PREFIXES.cmsBlogPosts}${query ? `?${query}` : ''}`, HubSpotResponses.blogPostList);
  }

  async getBlogPost(postId: string): Promise<BlogPost> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.cmsBlogPosts}/${pathSegment(postId)}`, HubSpotResponses.blogPost);
  }

  async createBlogPost(data: CreateBlogPostRequest): Promise<BlogPost> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.cmsBlogPosts}`, HubSpotResponses.blogPost, data);
  }

  async updateBlogPost(postId: string, data: UpdateBlogPostRequest): Promise<BlogPost> {
    return this.request('PATCH', `${HUBSPOT_API_PREFIXES.cmsBlogPosts}/${pathSegment(postId)}`, HubSpotResponses.blogPost, data);
  }

  async deleteBlogPost(postId: string): Promise<void> {
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.cmsBlogPosts}/${pathSegment(postId)}`, NoContentResponse);
  }

  // GraphQL API (used for Knowledge Base article queries)
  async graphqlQuery<T>(
    dataSchema: z.ZodType<T, z.ZodTypeDef, unknown>,
    query: string,
    variables?: Record<string, unknown>
  ): Promise<GraphQLResponse<T>> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.graphqlCollector}`, graphQLResponseSpec('graphql', dataSchema), {
      query,
      variables: variables ?? {},
    });
  }

  async searchSiteContent(
    query: string,
    type?: string,
    limit?: number,
    offset?: number
  ): Promise<SiteSearchResponse> {
    const params = new URLSearchParams();
    params.set('q', query);
    if (type) params.set('type', type);
    if (limit !== undefined) params.set('limit', String(limit));
    if (offset !== undefined) params.set('offset', String(offset));
    return this.request('GET', `${HUBSPOT_API_PREFIXES.cmsSiteSearch}?${params.toString()}`, HubSpotResponses.siteSearch);
  }

  // Files API
  async uploadFile(
    fileBuffer: Buffer,
    fileName: string,
    options: {
      folderPath?: string;
      access?: 'PUBLIC_INDEXABLE' | 'PUBLIC_NOT_INDEXABLE' | 'PRIVATE';
      signal?: AbortSignal;
    }
  ): Promise<HubSpotFile> {
    const boundary = `----FormBoundary${Date.now()}`;

    const optionsJson = JSON.stringify({ access: options.access || 'PRIVATE' });
    const folderPath = options.folderPath || '/';

    const parts: Buffer[] = [];
    const enc = (s: string) => Buffer.from(s, 'utf-8');
    const safeFileName = fileName.replace(/["\\]/g, '_').replace(/[\r\n]/g, '');

    // file part
    parts.push(enc(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(fileBuffer);
    parts.push(enc('\r\n'));

    // options part
    parts.push(enc(`--${boundary}\r\nContent-Disposition: form-data; name="options"\r\n\r\n${optionsJson}\r\n`));

    // folderPath part
    parts.push(enc(`--${boundary}\r\nContent-Disposition: form-data; name="folderPath"\r\n\r\n${folderPath}\r\n`));

    // fileName part
    parts.push(enc(`--${boundary}\r\nContent-Disposition: form-data; name="fileName"\r\n\r\n${fileName}\r\n`));

    parts.push(enc(`--${boundary}--\r\n`));

    return this.send(
      'POST',
      HUBSPOT_API_PREFIXES.files,
      HubSpotResponses.fileUpload,
      { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(parts) },
      { signal: options.signal },
    );
  }

  async importFileFromUrl(
    fileUrl: string,
    options: { folderPath?: string; fileName?: string; access?: 'PUBLIC_INDEXABLE' | 'PUBLIC_NOT_INDEXABLE' | 'PRIVATE' }
  ): Promise<HubSpotReply<'fileImportTask'>> {
    return this.request('POST', `${HUBSPOT_API_PREFIXES.files}/import-from-url/async`, HubSpotResponses.fileImportTask, {
      url: fileUrl,
      access: options.access || 'PRIVATE',
      folderPath: options.folderPath || '/',
      name: options.fileName,
      duplicateValidationStrategy: 'NONE',
      duplicateValidationScope: 'ENTIRE_PORTAL'
    });
  }

  async getImportStatus(taskId: string): Promise<HubSpotReply<'fileImportStatus'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.files}/import-from-url/async/tasks/${pathSegment(taskId)}/status`, HubSpotResponses.fileImportStatus);
  }

  async importFileFromUrlAndWait(
    fileUrl: string,
    options: { folderPath?: string; fileName?: string; access?: 'PUBLIC_INDEXABLE' | 'PUBLIC_NOT_INDEXABLE' | 'PRIVATE' },
    maxWaitMs = 30_000,
    pollIntervalMs = 1_000
  ): Promise<HubSpotFile> {
    const task = await this.importFileFromUrl(fileUrl, options);
    const deadline = Date.now() + maxWaitMs;

    while (Date.now() < deadline) {
      const status = await this.getImportStatus(task.id);
      if (status.status === 'COMPLETE') {
        return status.result;
      }
      if (status.status === 'CANCELED') {
        throw new HubSpotApiError(
          `File import was canceled`,
          400,
          status.errors
        );
      }
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }
    throw new HubSpotApiError(`File import timed out after ${maxWaitMs}ms (task ${task.id})`, 408);
  }

  async getFile(fileId: string, signal?: AbortSignal): Promise<HubSpotReply<'file'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.files}/${pathSegment(fileId)}`, HubSpotResponses.file, undefined, { signal });
  }

  async getFileSignedUrl(fileId: string): Promise<HubSpotReply<'fileSignedUrl'>> {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.files}/${pathSegment(fileId)}/signed-url`, HubSpotResponses.fileSignedUrl);
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.request('DELETE', `${HUBSPOT_API_PREFIXES.files}/${pathSegment(fileId)}`, NoContentResponse);
  }

  // Batch Read API (for hydrating list member IDs into full contact records)
  async batchReadContacts(ids: string[], properties?: string[]): Promise<HubSpotReply<'crmObjectBatch'>> {
    const body: { inputs: Array<{ id: string }>; properties?: string[] } = {
      inputs: ids.map(id => ({ id }))
    };
    if (properties && properties.length > 0) {
      body.properties = properties;
    }
    return this.request('POST', `${HUBSPOT_API_PREFIXES.crmObjects}/contacts/batch/read`, HubSpotResponses.crmObjectBatch, body);
  }

  // Conversations Inbox and Help Desk API
  async listConversationThreads(params: {
    associatedTicketId?: string;
    associatedContactId?: string;
    inboxId?: string;
    threadStatus?: 'OPEN' | 'CLOSED';
    limit?: number;
    after?: string;
    archived?: boolean;
    latestMessageTimestampAfter?: string;
    association?: 'TICKET';
  }): Promise<HubSpotReply<'conversationList'>> {
    const search = new URLSearchParams();
    if (params.associatedTicketId) search.set('associatedTicketId', params.associatedTicketId);
    if (params.associatedContactId) search.set('associatedContactId', params.associatedContactId);
    if (params.inboxId) search.set('inboxId', params.inboxId);
    if (params.threadStatus) search.set('threadStatus', params.threadStatus);
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.after) search.set('after', params.after);
    if (params.archived !== undefined) search.set('archived', String(params.archived));
    if (params.latestMessageTimestampAfter) {
      search.set('latestMessageTimestampAfter', params.latestMessageTimestampAfter);
      search.set('sort', 'latestMessageTimestamp');
    }
    if (params.association) search.set('association', params.association);
    const qs = search.toString();
    return this.request('GET', `${HUBSPOT_API_PREFIXES.conversationThreads}${qs ? `?${qs}` : ''}`, HubSpotResponses.conversationList);
  }

  async listConversationThreadMessages(
    threadId: string,
    params: { limit?: number; after?: string } = {}
  ): Promise<HubSpotReply<'conversationList'>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.after) search.set('after', params.after);
    const qs = search.toString();
    return this.request(
      'GET',
      `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}/messages${qs ? `?${qs}` : ''}`, HubSpotResponses.conversationList
    );
  }

  async getConversationThreadMessageOriginalContent(
    threadId: string,
    messageId: string
  ): Promise<HubSpotReply<'conversationContent'>> {
    return this.request(
      'GET',
      `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}/messages/${pathSegment(messageId)}/original-content`, HubSpotResponses.conversationContent
    );
  }

  async getConversationThread(threadId: string, signal?: AbortSignal) {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}?association=TICKET`,
      HubSpotResponses.conversationThread, undefined, { signal });
  }

  async getIncomingConversationMessage(threadId: string, messageId: string, signal?: AbortSignal) {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}/messages/${pathSegment(messageId)}`,
      HubSpotResponses.incomingConversationMessage, undefined, { signal });
  }

  async getConversationInbox(inboxId: string, signal?: AbortSignal) {
    return this.request('GET', `${HUBSPOT_API_PREFIXES.conversations}/inboxes/${pathSegment(inboxId)}`,
      HubSpotResponses.conversationInbox, undefined, { signal });
  }

  async createConversationMessage(threadId: string, body: ConversationMessageWrite, signal?: AbortSignal) {
    const receipt = await this.request('POST', `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}/messages`,
      HubSpotResponses.conversationMessageReceipt, body, { signal, singleWrite: true });
    if (receipt.conversationsThreadId !== threadId || receipt.type !== body.type ||
        receipt.status?.statusType === 'FAILED' || receipt.status?.failureDetails !== undefined) {
      throw new HubSpotWriteOutcomeUnknownError();
    }
    if (receipt.type === 'MESSAGE' && body.type === 'MESSAGE') {
      const [recipient] = receipt.recipients;
      const [confirmed] = body.recipients;
      const [sender] = receipt.senders;
      if (receipt.channelId !== body.channelId || receipt.channelAccountId !== body.channelAccountId ||
          (sender.actorId !== undefined && sender.actorId !== body.senderActorId) ||
          (recipient.actorId !== undefined && recipient.actorId !== confirmed.actorId) ||
          recipient.deliveryIdentifier.value !== confirmed.deliveryIdentifiers[0].value) {
        throw new HubSpotWriteOutcomeUnknownError();
      }
    }
    return receipt;
  }

  async changeConversationThread(threadId: string, change: ConversationThreadChange, signal?: AbortSignal) {
    const thread = `${HUBSPOT_API_PREFIXES.conversationThreads}/${pathSegment(threadId)}`;
    // The assignment endpoint's published reference uses the September API version.
    const assignee = `/conversations/conversations/2026-09/threads/${pathSegment(threadId)}/assignee`;
    const options = { signal, singleWrite: true };
    switch (change.operation) {
      case 'archive':
        return this.request('DELETE', thread, HubSpotResponses.conversationWriteNoContent, undefined, options);
      case 'unassign':
        return this.request('DELETE', assignee, HubSpotResponses.conversationWriteNoContent, undefined, options);
      case 'assign': {
        const result = await this.request('PUT', assignee, HubSpotResponses.conversationThread,
          { actorId: change.assigneeActorId }, options);
        if (result.id !== threadId || result.assignedTo !== change.assigneeActorId) {
          throw new HubSpotWriteOutcomeUnknownError();
        }
        return;
      }
      case 'restore': {
        const result = await this.request('PATCH', `${thread}?archived=true`, HubSpotResponses.conversationThread,
          { archived: false }, options);
        if (result.id !== threadId || result.archived) throw new HubSpotWriteOutcomeUnknownError();
        return;
      }
      case 'close':
      case 'reopen': {
        const status = change.operation === 'close' ? 'CLOSED' : 'OPEN';
        const result = await this.request('PATCH', thread, HubSpotResponses.conversationThread, { status }, options);
        if (result.id !== threadId || result.status !== status) throw new HubSpotWriteOutcomeUnknownError();
      }
    }
  }
}

import {
  getAccountManager,
  TokenFileMissingError,
} from '../modules/accounts/manager.js';

let clientInstance: HubSpotClient | null = null;

/**
 * Check if token is expired or expiring soon
 */
function isTokenExpired(expiresAt: number | undefined): boolean {
  if (!expiresAt) return true;
  return Date.now() >= expiresAt - TOKEN_EXPIRY_BUFFER_MS;
}

/**
 * Get a HubSpot client with automatic token refresh.
 * If the token is expired, it will be refreshed before returning the client.
 * 
 * In multi-instance mode (one MCP instance per account):
 * - If email is provided and matches the instance account, uses that account
 * - If email is provided but differs from instance account, throws an error
 * - If email is not provided, uses the instance's account (first/only account)
 */
export async function getHubSpotClientAsync(email?: string): Promise<HubSpotClient> {
  const manager = getAccountManager();
  const instanceEmail = await manager.getCurrentAccountEmail();
  
  // In multi-instance mode, reject requests for different accounts
  if (email && email !== instanceEmail) {
    throw new Error(
      `This HubSpot MCP instance is configured for ${instanceEmail}. ` +
      `To access ${email}, use the MCP instance configured for that account.`
    );
  }
  
  const targetEmail = instanceEmail;
  let token: HubSpotTokenData;
  try {
    token = await manager.loadToken(targetEmail);
  } catch (error) {
    if (error instanceof TokenFileMissingError) {
      throw new HubSpotAuthRequiredError('token_missing', error);
    }
    throw error;
  }
  
  if (!token.access_token) {
    throw new HubSpotAuthRequiredError('token_missing');
  }
  
  const getCurrentClient = () => clientInstance?.accountKey === targetEmail ? clientInstance : undefined;
  const getRejectedAccessToken = () => getCurrentClient()?.rejectedAccessToken;
  if (token.access_token === getRejectedAccessToken() || isTokenExpired(token.expires_at) || hasPendingRenewalSave(targetEmail)) {
    const refreshResult = await refreshTokenForAccount(targetEmail, token, { getRejectedAccessToken });
    if (refreshResult.status === 'auth_required') {
      if (refreshResult.reason === 'refresh_disabled') {
        throw new HubSpotAuthRequiredError('refresh_disabled');
      }
      if (refreshResult.reason === 'missing_refresh_token') {
        throw new HubSpotAuthRequiredError('missing_refresh_token');
      }
      throw new HubSpotAuthRequiredError('invalid_grant');
    }

    token = refreshResult.token;
    logger.info({ account: deriveHubSpotAccountHash(targetEmail) }, 'token_refreshed');
  }
  if (token.access_token === getRejectedAccessToken()) {
    throw new RefreshTransientError('HubSpot sign-in renewal is temporarily unavailable');
  }
  
  // Reuse client only if same account AND the same access token. A
  // same-account token file replacement (reconnect that doesn't go through the
  // expiry-refresh branch above) must build a new client — otherwise API calls
  // keep using the stale token and per-token memoisation (tokenCacheKey, e.g.
  // the sales-email-read scope check) describes the wrong credential.
  const currentClient = getCurrentClient();
  if (currentClient?.tokenCacheKey === token.access_token) {
    return currentClient;
  }
  
  clientInstance = new HubSpotClient(token.access_token, targetEmail);
  return clientInstance;
}

// Synchronous version for backward compatibility - throws if no token cached
export function getHubSpotClient(): HubSpotClient {
  if (!clientInstance) {
    throw new Error('HubSpot client not initialized. Call getHubSpotClientAsync first or use list_hubspot_accounts to check connection.');
  }
  return clientInstance;
}

export function setHubSpotClient(client: HubSpotClient): void {
  clientInstance = client;
}
