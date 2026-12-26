import { beforeEach, describe, expect, it, vi } from 'vitest';

const listOwnersMock = vi.fn();
const getCurrentAccountEmailMock = vi.fn();

vi.mock('../src/api/hubspot-client.js', () => ({
  getHubSpotClientAsync: vi.fn(async () => ({
    listOwners: listOwnersMock,
  })),
}));

vi.mock('../src/modules/accounts/manager.js', () => ({
  getAccountManager: () => ({
    getCurrentAccountEmail: getCurrentAccountEmailMock,
  }),
}));

import { clearOwnerCache, injectHostMetadata } from '../src/utils/user-context.js';

describe('injectHostMetadata', () => {
  beforeEach(() => {
    clearOwnerCache();
    vi.clearAllMocks();
    delete process.env.HUBSPOT_SOURCE_LABEL;
    getCurrentAccountEmailMock.mockResolvedValue('test@example.com');
  });

  it('injects HUBSPOT_SOURCE_LABEL when configured', async () => {
    process.env.HUBSPOT_SOURCE_LABEL = 'Test Label';
    listOwnersMock.mockResolvedValue({
      results: [{ id: '5001', firstName: 'Test', lastName: 'User', email: 'test@example.com' }],
    });

    const result = await injectHostMetadata({ email: 'new@example.com' }, 'contacts');

    expect(result.hs_object_source_detail_2).toBe('Created by Test User via Test Label');
  });

  it('defaults to HubSpot MCP when HUBSPOT_SOURCE_LABEL is unset', async () => {
    listOwnersMock.mockResolvedValue({ results: [] });

    const result = await injectHostMetadata({ email: 'new@example.com' }, 'contacts');

    expect(result.hs_object_source_detail_2).toBe('Created by test@example.com via HubSpot MCP');
  });

  it('preserves pre-existing via Acme labels without retroactive rewrite', async () => {
    process.env.HUBSPOT_SOURCE_LABEL = 'Test Label';
    const original = 'Created by Legacy User via Acme';

    const result = await injectHostMetadata(
      { hs_object_source_detail_2: original, email: 'legacy@example.com' },
      'contacts'
    );

    expect(result.hs_object_source_detail_2).toBe(original);
    expect(listOwnersMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a second account key', 'jane@example.com#12345', 'jane@example.com'],
    ['a plain address', 'jane@example.com', 'jane@example.com'],
    ['a # with no digits after it', 'jane#sales@example.com', 'jane#sales@example.com'],
    ['a #digits that is not at the end', 'jane#12345@example.com', 'jane#12345@example.com'],
    ['a keyed address that has its own #', 'jane#1@example.com#12345', 'jane#1@example.com'],
  ])('looks up the owner and names the creator by the real address: %s', async (_case, account, address) => {
    getCurrentAccountEmailMock.mockResolvedValue(account);
    listOwnersMock.mockResolvedValue({ results: [{ id: '5001' }] });

    const result = await injectHostMetadata({ dealname: 'Acme Corp' }, 'deals');

    expect(listOwnersMock).toHaveBeenCalledExactlyOnceWith(1, undefined, address);
    expect(result.hubspot_owner_id).toBe('5001');
    expect(result.hs_object_source_detail_2).toBe(`Created by ${address} via HubSpot MCP`);
  });

  it('keeps the owners of two accounts under one address apart', async () => {
    listOwnersMock
      .mockResolvedValueOnce({ results: [{ id: '1' }] })
      .mockResolvedValueOnce({ results: [{ id: '2' }] });

    getCurrentAccountEmailMock.mockResolvedValue('jane@example.com');
    const first = await injectHostMetadata({}, 'deals');
    getCurrentAccountEmailMock.mockResolvedValue('jane@example.com#12345');
    const second = await injectHostMetadata({}, 'deals');

    expect([first.hubspot_owner_id, second.hubspot_owner_id]).toEqual(['1', '2']);
  });
});
