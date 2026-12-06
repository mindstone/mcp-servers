import fs from 'node:fs';
import path from 'node:path';

export type BridgeCall = {
  op: string;
  identity?: unknown;
  rejectedAccessToken?: string;
  grant?: { identity: unknown; opId: string; tokens: unknown };
  publication?: { opId: string; outcome: { kind: string; tokens?: unknown } };
};
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Shared deterministic host bridge; fixture values are deliberately not credentials. */
export class FakeBridge {
  readonly statePath: string;
  readonly calls: BridgeCall[] = [];
  readonly saves: string[] = [];
  private readonly heads = new Map<string, unknown>();
  private beforeAdmissionReply?: () => Promise<void>;
  admission = 'permit';
  currentUntilRejected = false;
  publication = 'published';
  saveSucceeds = true;
  beforePublish = () => {};
  readonly current: { accessToken: string; refreshToken: string; expiresAt: number | null; expires_in?: number } = { accessToken: 'current-access', refreshToken: 'current-refresh', expiresAt: Date.now() + 3600000 };

  constructor(directory: string) {
    this.statePath = path.join(directory, 'bridge.json');
    fs.writeFileSync(this.statePath, JSON.stringify({ port: 12345, token: 'fixture-only' }));
  }

  pauseNextAdmission() {
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const pause = new Promise<void>(resolve => { release = resolve; });
    this.beforeAdmissionReply = () => {
      this.beforeAdmissionReply = undefined;
      started();
      return pause;
    };
    return { started: pending, release };
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    if (new URL(url).pathname !== '/credentials/renewal') {
      const input = JSON.parse(String(init?.body)) as { refreshToken: string };
      if (this.saveSucceeds) this.saves.push(input.refreshToken);
      return json({ success: this.saveSucceeds });
    }
    const call = JSON.parse(String(init?.body)) as BridgeCall;
    this.calls.push(call);
    if (call.op === 'publishRefresh') {
      this.beforePublish();
      if (this.publication === 'published' && call.publication?.outcome.kind === 'success') {
        this.heads.set(JSON.stringify(call.identity), call.publication.outcome.tokens);
      }
      return json({ success: true, result: this.publication });
    }
    if (this.admission === 'unreachable') throw new Error('Fixture bridge unavailable');
    const head = this.heads.get(JSON.stringify(call.grant!.identity));
    const current = this.currentUntilRejected ? head ?? this.current : head;
    const rejectedCurrent = this.currentUntilRejected && (current as typeof this.current).accessToken === call.rejectedAccessToken;
    const result = this.admission === 'permit' && current && !rejectedCurrent ? { kind: 'current', tokens: current } : this.admission === 'permit' ? {
      kind: 'permit', permit: { grantId: 'fixture-grant', epoch: 'fixture-epoch', revision: 1, opId: call.grant!.opId },
      tokens: { refreshToken: 'permitted-refresh' },
    } : this.admission === 'current' ? { kind: 'current', tokens: this.current } : { kind: this.admission };
    await this.beforeAdmissionReply?.();
    return json({ success: true, result });
  }
}
