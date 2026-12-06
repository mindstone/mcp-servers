import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as Vitest from 'vitest';
import { ConnectorRenewal, createConnectorRenewalClient, RenewalAttemptError, renewalFailureOutcome, coordinateRefreshGrant } from '../src/client.js';
import { FakeBridge, json } from './fake-bridge.js';

/** Run by a consuming package's Vitest runner against the canonical source. */
export function renewalSecurityTests(api: Pick<typeof Vitest, 'describe' | 'it' | 'expect' | 'beforeEach' | 'afterEach' | 'vi'>) {
  const { describe, it, expect, beforeEach, afterEach, vi } = api;
  describe('canonical renewal security', () => {
    let directory: string;
    let bridge: FakeBridge;
    const identity = { catalogId: 'fixture', envKey: 'FIXTURE_REFRESH_TOKEN' };
    const input = { refreshToken: 'old-refresh' };
    const output = { accessToken: 'fresh-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 3600000 };
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-security-'));
      bridge = new FakeBridge(directory);
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => bridge.fetch(url, init));
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks(); vi.unstubAllGlobals();
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it.each([408, 429, 500, 503])('HTTP %i takes precedence over invalid_grant', status => {
      expect(renewalFailureOutcome({ kind: 'http', status, code: 'invalid_grant' })).toBe('uncertain');
    });
    it.each([400, 401, 403, 404])('only HTTP 400/401 invalid_grant is rejected (%i)', status => {
      expect(renewalFailureOutcome({ kind: 'http', status, code: 'invalid_grant' }))
        .toBe(status === 400 || status === 401 ? 'rejected' : 'not_dispatched');
    });
    it.each(['unset', 'permit', 'legacy'])('a save failure retains the rotation and hides raw errors (%s)', async mode => {
      bridge.admission = mode;
      const renewal = new ConnectorRenewal(mode === 'unset' ? undefined : bridge.statePath, '[fixture]');
      const request = vi.fn(async () => output);
      const save = vi.fn().mockRejectedValueOnce(Object.assign(new Error('private-save-detail'), { code: 'EIO' })).mockResolvedValue(undefined);
      await expect(renewal.refresh(identity, input, request, save)).rejects.toThrow('Renewed sign-in could not be saved');
      expect(bridge.calls.filter(call => call.op === 'publishRefresh')).toHaveLength(0);
      await expect(renewal.refresh(identity, input, request, save)).resolves.toEqual(output);
      expect(bridge.calls.filter(call => call.op === 'publishRefresh')).toHaveLength(mode === 'permit' ? 1 : 0);
      expect(request).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenLastCalledWith(output, expect.objectContaining({ refreshToken: mode === 'permit' ? 'permitted-refresh' : 'old-refresh' }), expect.any(Function));
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('save failed'), expect.objectContaining({ errorCode: 'EIO' }));
    });
    it.each(['unset', 'legacy', 'permit', 'pending-publication'])('a superseded save is final and leaves credentials usable (%s)', async mode => {
      bridge.admission = mode === 'pending-publication' ? 'permit' : mode;
      bridge.publication = mode === 'pending-publication' ? 'wait' : 'published';
      const renewal = new ConnectorRenewal(mode === 'unset' ? undefined : bridge.statePath, '[fixture]');
      let rotation = 0;
      const request = vi.fn(async () => ({ ok: true as const, token: {
        access_token: `access-${++rotation}`, refresh_token: `rotation-${rotation}`, expires_in: 3600,
      } }));
      const save = vi.fn().mockResolvedValueOnce({ success: false, superseded: true }).mockResolvedValue({ success: true });
      const first = await coordinateRefreshGrant(renewal, identity, 'old-refresh', request, save);
      expect(first.token.access_token).toBe('access-1');
      if (mode === 'permit' || mode === 'pending-publication') {
        expect(bridge.calls.at(-1)?.publication?.outcome).toEqual({ kind: 'uncertain' });
      }
      if (mode === 'pending-publication') {
        await expect(coordinateRefreshGrant(renewal, identity, 'rotation-1', request, save))
          .resolves.toEqual({ ok: false, failure: { kind: 'timeout' } });
        expect(save).toHaveBeenCalledTimes(1);
      }
      bridge.publication = 'published';
      const second = await coordinateRefreshGrant(renewal, identity, 'rotation-1', request, save);
      expect(second.token.access_token).toBe('access-2');
      expect(save.mock.calls).toEqual([['rotation-1', mode === 'permit' || mode === 'pending-publication' ? 'permitted-refresh' : 'old-refresh', expect.any(Function)],
        ['rotation-2', mode === 'permit' || mode === 'pending-publication' ? 'permitted-refresh' : 'rotation-1', expect.any(Function)]]);
      expect(request).toHaveBeenCalledTimes(2);
    });

    it.each(['wait', 'conflict', 'invalid', 'needs_re_sign_in'])('keeps in-memory credentials after a superseded save even when publication says %s', async publication => {
      bridge.publication = publication;
      const renewal = new ConnectorRenewal(bridge.statePath, '[fixture]');
      const save = vi.fn(async () => ({ success: false, superseded: true }));
      const result = await coordinateRefreshGrant(renewal, identity, 'old-refresh', async () => ({
        ok: true, token: { access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 },
      }), save);
      expect(result.token.access_token).toBe('fresh-access');
      expect(bridge.calls.at(-1)?.publication?.outcome).toEqual({ kind: 'uncertain' });
      expect(save).toHaveBeenCalledTimes(1);
    });

    it.each(['unset', 'legacy'])('a rejected token is remembered until a new sign-in (%s)', async mode => {
      bridge.admission = mode;
      const renewal = new ConnectorRenewal(mode === 'unset' ? undefined : bridge.statePath, '[fixture]');
      const request = vi.fn(async (): Promise<typeof output> => { throw new RenewalAttemptError('rejected'); });
      await expect(renewal.refresh(identity, input, request, vi.fn())).rejects.toThrow();
      await expect(renewal.refresh(identity, input, request, vi.fn())).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
      request.mockResolvedValueOnce(output);
      await renewal.refresh(identity, { refreshToken: 'replacement-refresh' }, request, vi.fn());
      expect(request).toHaveBeenCalledTimes(2);
    });
    it.each(['permit', 'legacy'])('asks the coordinator again after rejection so an external sign-in heals (%s)', async mode => {
      bridge.admission = mode;
      const renewal = new ConnectorRenewal(bridge.statePath, '[fixture]');
      const request = vi.fn(async (): Promise<typeof output> => { throw new RenewalAttemptError('rejected'); });
      await expect(renewal.refresh(identity, input, request, vi.fn())).rejects.toThrow();
      bridge.admission = 'needs_re_sign_in';
      await expect(renewal.refresh(identity, input, request, vi.fn())).rejects.toThrow();
      bridge.admission = 'current';
      const save = vi.fn();
      await expect(renewal.refresh(identity, input, request, save)).resolves.toEqual(bridge.current);
      expect(bridge.calls.filter(call => call.op === 'beforeRefresh')).toHaveLength(3);
      expect(request).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith(bridge.current, input, expect.any(Function));
    });
    it.each(['unset', 'legacy'])('an expired retained success renews with the rotated token (%s)', async mode => {
      bridge.admission = mode;
      const renewal = new ConnectorRenewal(mode === 'unset' ? undefined : bridge.statePath, '[fixture]');
      const expired = { ...output, expiresAt: Date.now() - 1 };
      const request = vi.fn(async () => expired);
      const save = vi.fn().mockRejectedValueOnce(new Error('save unavailable')).mockResolvedValue(undefined);
      await expect(renewal.refresh(identity, input, request, save)).rejects.toThrow();
      const next = vi.fn(async () => output);
      await renewal.refresh(identity, input, next, save);
      expect(next).toHaveBeenCalledWith(expired, expect.any(Function));
      expect(request).toHaveBeenCalledTimes(1);
    });
    it.each(['permit', 'wait'])('refuses another operation id in a %s reply', async kind => {
      const other = { grantId: 'grant', epoch: 'epoch', revision: 1, opId: '00000000-0000-4000-8000-000000000001' };
      vi.stubGlobal('fetch', async () => json({ success: true, result: kind === 'permit'
        ? { kind, permit: other, tokens: input }
        : { kind, publication: { ...other, outcome: { kind: 'rejected' } } } }));
      const request = vi.fn();
      await expect(new ConnectorRenewal(bridge.statePath, '[fixture]').refresh(identity, input, request, vi.fn())).rejects.toThrow('temporarily unavailable');
      expect(request).not.toHaveBeenCalled();
    });
    it('caps a streamed coordinator reply and cancels before parsing', async () => {
      const cancel = vi.fn();
      let chunks = 0;
      vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
        pull(controller) { chunks++; controller.enqueue(new Uint8Array(32768)); }, cancel,
      })));
      const client = createConnectorRenewalClient(bridge.statePath, '[fixture]');
      expect(await client.beforeRefresh({ identity, tokens: input, opId: crypto.randomUUID() })).toEqual({ kind: 'wait' });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(chunks).toBeLessThanOrEqual(4);
    });
    it('accepts a valid reply at exactly 64 KiB', async () => {
      const reply = JSON.stringify({ success: true, result: { kind: 'legacy' } });
      vi.stubGlobal('fetch', async () => new Response(reply.padEnd(65536, ' ')));
      expect(await createConnectorRenewalClient(bridge.statePath, '[fixture]')
        .beforeRefresh({ identity, tokens: input, opId: crypto.randomUUID() })).toEqual({ kind: 'legacy' });
    });
  });
}
