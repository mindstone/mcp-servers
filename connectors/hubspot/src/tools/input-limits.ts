export const MAX_FAN_OUT = 100;
export const MAX_STRING_BODY_LENGTH = 1_048_576;

/**
 * Bounds for the `properties` array of a CRM read tool (DoS hardening), in its
 * input schema (definitions.ts), and for how many names, of a read or a search,
 * property-validation.ts checks. A record search takes a longer list, up to
 * MAX_SEARCH_LIST_ENTRIES; names past these bounds go to HubSpot unchecked, and
 * the answer says so with `propertiesComplete: false`.
 * Generous enough not to break a legitimate "fetch all properties" request
 * (a portal has ~50-150 properties).
 */
export const MAX_REQUESTED_PROPERTIES = 200;
export const MAX_REQUESTED_PROPERTY_NAME_LENGTH = 256;

/**
 * Ready-to-spread JSON Schema fragment for a read tool's `properties` array.
 * Spread into each tool's schema so all of them cap identically.
 */
export const PROPERTIES_ARRAY_SCHEMA = {
  type: 'array' as const,
  items: { type: 'string' as const, maxLength: MAX_REQUESTED_PROPERTY_NAME_LENGTH },
  maxItems: MAX_REQUESTED_PROPERTIES,
};

/**
 * Most entries in a list given to a record search (properties, filters, values). It only bounds the
 * work on a list HubSpot would refuse anyway: HubSpot answers 400 to a search body over 3,000
 * characters, and 10,000 entries take at least 20,000. It also equals the 10,000 custom properties
 * for a whole account in HubSpot's example of an account's limits (1,000 for one object type).
 * https://developers.hubspot.com/docs/api-reference/latest/crm/search-the-crm
 * https://developers.hubspot.com/docs/api-reference/latest/crm/limits-tracking/guide
 */
export const MAX_SEARCH_LIST_ENTRIES = 10_000;

export type InputTooLargePayload = {
  status: 'error';
  errorCode: 'INPUT_TOO_LARGE';
  message: string;
  isError: true;
  suggestion: string;
};

export const MAX_ASSOCIATION_IDS_MESSAGE = 'Maximum 100 IDs per association type per call';

function throwInputTooLarge(message: string): never {
  const payload: InputTooLargePayload = {
    status: 'error',
    errorCode: 'INPUT_TOO_LARGE',
    message,
    isError: true,
    suggestion: 'Split the request into smaller batches and retry.',
  };
  throw new Error(JSON.stringify(payload));
}

export function assertMaxFanOut(
  ids: string[] | undefined,
  fieldPath: string,
  limit = MAX_FAN_OUT,
): void {
  if (ids && ids.length > limit) {
    throwInputTooLarge(
      `${fieldPath} contains ${ids.length} IDs; maximum is ${limit} per call because HubSpot batch APIs accept up to ${limit} records. Split into batches of up to ${limit} and retry.`,
    );
  }
}

/**
 * Membership-write tools take a non-empty ID list — an empty array would be a
 * no-op write the model believes succeeded. Rejected before any API call, in
 * the same INVALID_ARGUMENTS shape as the path validators.
 */
export function assertNonEmptyIdList(ids: string[] | undefined, fieldPath: string): void {
  if (!ids || ids.length === 0) {
    throw new Error(`INVALID_ARGUMENTS: ${fieldPath} must contain at least one ID`);
  }
}

export function assertAssociationFanOut(associations: {
  contactIds?: string[];
  companyIds?: string[];
  dealIds?: string[];
  ticketIds?: string[];
} | undefined): void {
  assertMaxFanOut(associations?.contactIds, 'associations.contactIds');
  assertMaxFanOut(associations?.companyIds, 'associations.companyIds');
  assertMaxFanOut(associations?.dealIds, 'associations.dealIds');
  assertMaxFanOut(associations?.ticketIds, 'associations.ticketIds');
}

export function assertStringBodySize(
  value: string | undefined,
  fieldPath: string,
  limit = MAX_STRING_BODY_LENGTH,
): void {
  if (typeof value === 'string') {
    const byteLength = Buffer.byteLength(value, 'utf8');
    if (byteLength > limit) {
      throwInputTooLarge(
        `${fieldPath} is ${byteLength} bytes; maximum is ${limit} bytes (1 MiB). Shorten this field and retry.`,
      );
    }
  }
}

export function assertRecordStringBodySizes(
  values: Record<string, string> | undefined,
  fieldPath = 'properties',
): void {
  if (!values) {
    return;
  }

  for (const [key, value] of Object.entries(values)) {
    assertStringBodySize(value, `${fieldPath}.${key}`);
  }
}
