/**
 * HubSpot documents more association-label categories than the two this connector
 * creates (INTEGRATOR_DEFINED, and newer ones such as WORK). A portal with any
 * of them must still list its labels rather than fail with INVALID_RESPONSE.
 */
import { describe, expect, it } from 'vitest';
import { HubSpotResponses } from '../src/api/response-schemas.js';

describe('association label categories', () => {
  it('accepts every category HubSpot returns', () => {
    const reply = {
      results: [
        { category: 'HUBSPOT_DEFINED', typeId: 1, label: null },
        { category: 'USER_DEFINED', typeId: 101, label: 'Champion' },
        { category: 'INTEGRATOR_DEFINED', typeId: 202, label: 'Synced' },
        { category: 'WORK', typeId: 303 },
      ],
    };
    const parsed = HubSpotResponses.associationLabels.schema.safeParse(reply);
    expect(parsed.success).toBe(true);
  });

  it('still requires a category and typeId', () => {
    expect(HubSpotResponses.associationLabels.schema.safeParse({ results: [{ typeId: 1 }] }).success).toBe(false);
    expect(HubSpotResponses.associationLabels.schema.safeParse({ results: [{ category: 'USER_DEFINED' }] }).success).toBe(false);
  });
});
