import fs from 'node:fs';
import stateFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as Vitest from 'vitest';
import type { ConnectorRenewal } from '../src/client.js';
import { FakeBridge } from './fake-bridge.js';

type RenewalClient = new (statePath: string, logPrefix: string) => Pick<ConnectorRenewal, 'refresh'>;

export function testRejectionTiming(api: Pick<typeof Vitest, 'afterEach' | 'beforeEach' | 'expect' | 'it' | 'vi'>,
  Renewal: RenewalClient) {
  const { afterEach, beforeEach, expect, it, vi } = api;
  const identity = { provider: 'fixture', relativePath: 'credentials/fixture.json' };
  const input = { accessToken: 'original', refreshToken: 'initial' };
  const rejected = { accessToken: 'rejected-fixture', refreshToken: 'rotated' };
  const fresh = { accessToken: 'fresh-fixture', refreshToken: 'fresh-refresh' };
  let directory: string;
  let bridge: FakeBridge;
  let renewal: InstanceType<RenewalClient>;
  let rejection: string | undefined;

  const publications = () => bridge.calls.filter(call => call.op === 'publishRefresh')
    .map(call => call.publication?.outcome);
  const options = { getRejectedAccessToken: () => rejection };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-timing-'));
    bridge = new FakeBridge(directory);
    renewal = new Renewal(bridge.statePath, '[fixture]');
    rejection = undefined;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => bridge.fetch(url, init));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('uses the joined caller rejection before saving or reporting success', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const grant = vi.fn().mockImplementationOnce(async () => { await pending; return rejected; })
      .mockResolvedValue(fresh);
    const save = vi.fn();
    const leader = renewal.refresh(identity, input, grant, save);
    await vi.waitFor(() => expect(grant).toHaveBeenCalledTimes(1));
    const joiner = renewal.refresh(identity, input, grant, save, undefined, { rejectedAccessToken: rejected.accessToken });
    release();
    expect(await Promise.all([leader, joiner])).toEqual([fresh, fresh]);
    expect(save.mock.calls.map(([tokens]) => tokens)).toEqual([fresh]);
    expect(publications()).toEqual([{ kind: 'uncertain' }, { kind: 'success', tokens: fresh }]);
  });

  it('checks rejection after save preparation and before starting the write', async () => {
    const written: string[] = [];
    const grant = vi.fn().mockResolvedValueOnce(rejected).mockResolvedValue(fresh);
    const save = async (tokens: typeof fresh, _input: unknown, assertUsable?: () => void) => {
      await Promise.resolve();
      if (tokens.accessToken === rejected.accessToken) rejection = tokens.accessToken;
      assertUsable?.();
      written.push(tokens.accessToken);
    };
    await expect(renewal.refresh(identity, input, grant, save, undefined, options)).resolves.toEqual(fresh);
    expect(written).toEqual([fresh.accessToken]);
    expect(publications()).toEqual([{ kind: 'uncertain' }, { kind: 'success', tokens: fresh }]);
  });

  it('chooses the report outcome after the coordinator state read', async () => {
    const open = stateFs.open.bind(stateFs);
    let publicationRead = false;
    vi.spyOn(stateFs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (publicationRead) {
        publicationRead = false;
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          rejection = rejected.accessToken;
        };
      }
      return file;
    });
    const grant = vi.fn().mockResolvedValueOnce(rejected).mockResolvedValue(fresh);
    const save = async (tokens: typeof fresh) => { publicationRead = tokens.accessToken === rejected.accessToken; };
    await expect(renewal.refresh(identity, input, grant, save, undefined, options)).resolves.toEqual(fresh);
    expect(publications()).toEqual([{ kind: 'uncertain' }, { kind: 'success', tokens: fresh }]);
  });

  it('reports uncertainty if the report was already sent when rejection arrived', async () => {
    bridge.currentUntilRejected = true;
    bridge.current.accessToken = input.accessToken;
    rejection = input.accessToken;
    bridge.beforePublish = () => { rejection = rejected.accessToken; };
    const grant = vi.fn().mockResolvedValueOnce(rejected).mockResolvedValue(fresh);
    await expect(renewal.refresh(identity, input, grant, vi.fn(), undefined, options)).resolves.toEqual(fresh);
    expect(publications()).toEqual([
      { kind: 'success', tokens: rejected }, { kind: 'uncertain' }, { kind: 'success', tokens: fresh },
    ]);
  });
}
