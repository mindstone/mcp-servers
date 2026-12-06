import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { FakeBridge } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
import { ConnectorRenewal, coordinateRefreshGrant, RenewalWaitError } from '../src/vendor/renewalCoordinatorClient.js';

let directory: string;
let bridge: FakeBridge;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-client-'));
  bridge = new FakeBridge(directory);
  vi.stubGlobal('fetch', vi.fn((url, init) => bridge.fetch(String(url), init)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});
const identity = { catalogId: 'bundled-quickbooks', envKey: 'QUICKBOOKS_REFRESH_TOKEN' };
const input = { refreshToken: 'initial-refresh' };
const output = { accessToken: 'access', refreshToken: 'rotated', expiresAt: Date.now() + 3600000 };

it('refresh-only adoption waits without returning a token-less success', async () => {
  bridge.admission = 'wait';
  const request = vi.fn();
  await expect(new ConnectorRenewal(bridge.statePath, '[test]').refresh(identity, input, request, vi.fn()))
    .rejects.toBeInstanceOf(RenewalWaitError);
  expect(request).not.toHaveBeenCalled();
});

it('flights and pending publications use the full file or env identity', async () => {
  bridge.publication = 'wait';
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  const identities = [identity,
    { provider: identity.catalogId, relativePath: identity.envKey },
    { ...identity, envKey: 'ANOTHER_REFRESH_TOKEN' },
    { ...identity, catalogId: 'bundled-other' },
    { provider: 'salesforce', relativePath: 'credentials/jane.example_com.token.json' },
    { provider: 'zendesk', relativePath: 'credentials/jane.example_com.token.json' },
  ];
  const requests = identities.map(() => vi.fn(async () => output));
  await Promise.all(identities.map((key, index) => renewal.refresh(key, input, requests[index], vi.fn())));
  expect(bridge.calls.filter(call => call.op === 'beforeRefresh')).toHaveLength(identities.length);
  for (const request of requests) expect(request).toHaveBeenCalledTimes(1);
  bridge.publication = 'published';
  await Promise.all(identities.map((key, index) => renewal.refresh(key, input, requests[index], vi.fn())));
  for (const request of requests) expect(request).toHaveBeenCalledTimes(1);
  const publications = bridge.calls.filter(call => call.op === 'publishRefresh');
  expect(publications).toHaveLength(identities.length * 2);
  expect(new Set(publications.map(call => call.publication!.opId)).size).toBe(identities.length);
});

it('a failed save retains the success for retry and never spends again', async () => {
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  const request = vi.fn(async () => output);
  const save = vi.fn().mockRejectedValueOnce(new Error('Fixture disk unavailable')).mockResolvedValue(undefined);
  await expect(renewal.refresh(identity, input, request, save)).rejects.toThrow('Renewed sign-in could not be saved');
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh']);
  const admission = bridge.calls[0];
  await expect(renewal.refresh(identity, input, request, save)).resolves.toMatchObject(output);
  expect(request).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(2);
  expect(bridge.calls.map(call => call.op)).toEqual(['beforeRefresh', 'publishRefresh']);
  expect(bridge.calls[1].publication).toMatchObject({ opId: admission.grant!.opId, outcome: { kind: 'success' } });
});

it('refresh-only callers can acknowledge a pending success with the rotated refresh token', async () => {
  bridge.publication = 'wait';
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  const request = vi.fn(async () => output);
  await renewal.refresh(identity, input, request, vi.fn());
  bridge.publication = 'published';
  await renewal.refresh(identity, { refreshToken: output.refreshToken }, request, vi.fn());
  expect(request).toHaveBeenCalledTimes(1);
  expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('success');
});

it('a successful provider reply must contain an access token', async () => {
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  await expect(renewal.refresh(identity, input,
    async (_input, dispatched) => { dispatched(); return { refreshToken: 'rotated' } as never; }, vi.fn()))
    .rejects.toBeInstanceOf(RenewalWaitError);
  expect(bridge.calls.at(-1)?.publication?.outcome.kind).toBe('uncertain');
});

it.each([
  { kind: 'http', status: 401, code: 'invalid_grant' },
  { kind: 'network', error: new Error('Fixture connection unavailable') },
  { kind: 'malformed', status: 200 },
] as const)('both callers receive the same $kind failure from one provider attempt', async failure => {
  if (failure.kind === 'http') bridge.publication = 'needs_re_sign_in';
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  const request = vi.fn(async (_input: string, dispatched: () => void) => {
    dispatched();
    return { ok: false as const, failure };
  });
  const save = vi.fn();
  const refresh = () => coordinateRefreshGrant(renewal, identity, input.refreshToken, request, save);
  const results = await Promise.allSettled([refresh(), refresh()]);
  expect(results).toEqual(Array(2).fill({ status: 'fulfilled', value: { ok: false, failure } }));
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  ['needs_re_sign_in', { kind: 'http', status: 400, code: 'invalid_grant' }],
  ['conflict', { kind: 'timeout' }],
] as const)('both callers follow the publication decision when it returns %s', async (status, failure) => {
  bridge.publication = status;
  const renewal = new ConnectorRenewal(bridge.statePath, '[test]');
  const request = vi.fn(async (_input: string, dispatched: () => void) => {
    dispatched();
    return { ok: false as const, failure: { kind: 'network' as const } };
  });
  const refresh = () => coordinateRefreshGrant(renewal, identity, input.refreshToken, request, vi.fn());
  expect(await Promise.all([refresh(), refresh()])).toEqual(Array(2).fill({ ok: false, failure }));
  expect(request).toHaveBeenCalledTimes(1);
});
