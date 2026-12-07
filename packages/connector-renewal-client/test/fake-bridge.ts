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
  readonly publicationBodies: string[] = [];
  readonly saves: string[] = [];
  private readonly receipts = new Map<string, string>();
  private readonly pending = new Map<string, { opId: string; uncertain?: boolean }>();
  private readonly needsSignIn = new Set<string>();
  strictRenewals = false;
  loseNextAcknowledgement = false;
  persistedRefreshToken?: string;
  private readonly heads = new Map<string, unknown>();
  private beforeAdmissionReply?: () => Promise<void>;
  beforeAdmission = () => {};
  admission = 'permit';
  currentUntilRejected = false;
  permitRefreshToken = 'permitted-refresh';
  publication = 'published';
  saveSucceeds = true;
  beforePublish = () => {};
  readonly current: { accessToken: string; refreshToken: string; expiresAt: number | null; expires_in?: number } = { accessToken: 'current-access', refreshToken: 'current-refresh', expiresAt: Date.now() + 3600000 };

  constructor(directory: string) {
    this.statePath = path.join(directory, 'bridge.json');
    fs.writeFileSync(this.statePath, JSON.stringify({ port: 12345, token: 'fixture-only' }));
  }

  replaceSignIn(identity: unknown, tokens: { refreshToken: string }) {
    const key = JSON.stringify(identity);
    this.persistedRefreshToken = tokens.refreshToken;
    this.heads.set(key, tokens);
    this.pending.delete(key);
    this.needsSignIn.delete(key);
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
    const bytes = String(init?.body);
    const call = JSON.parse(bytes) as BridgeCall;
    this.calls.push(call);
    if (call.op === 'publishRefresh') {
      this.publicationBodies.push(bytes);
      this.beforePublish();
      if (this.strictRenewals) {
        const { opId, outcome } = call.publication!;
        if (outcome.kind === 'success' && this.persistedRefreshToken !== undefined
          && (outcome.tokens as typeof this.current).refreshToken !== this.persistedRefreshToken) {
          return json({ success: true, result: 'wait' });
        }
        const key = JSON.stringify(call.identity);
        const body = JSON.stringify(outcome);
        const receipt = this.receipts.get(opId);
        if (receipt !== undefined) return json({ success: true, result: receipt === body ? 'published' : 'conflict' });
        const active = this.pending.get(key);
        if (active?.opId !== opId) return json({ success: true, result: 'conflict' });
        if (this.publication === 'published') {
          if (outcome.kind === 'uncertain') {
            active.uncertain = true;
          } else {
            this.pending.delete(key);
            this.receipts.set(opId, body);
            if (outcome.kind === 'success') this.heads.set(key, outcome.tokens);
            if (outcome.kind === 'rejected') this.needsSignIn.add(key);
          }
        }
        if (this.loseNextAcknowledgement) {
          this.loseNextAcknowledgement = false;
          throw new Error('Fixture acknowledgement lost');
        }
        return json({ success: true, result: this.publication });
      }
      if (this.publication === 'published' && call.publication?.outcome.kind === 'success') {
        this.heads.set(JSON.stringify(call.identity), call.publication.outcome.tokens);
      }
      return json({ success: true, result: this.publication });
    }
    if (this.admission === 'unreachable') throw new Error('Fixture bridge unavailable');
    this.beforeAdmission();
    if (this.strictRenewals && this.admission === 'permit') {
      const { identity, tokens, opId } = call.grant!;
      const key = JSON.stringify(identity);
      const current = (this.heads.get(key) ?? tokens) as typeof this.current;
      if (this.needsSignIn.has(key)) return json({ success: true, result: { kind: 'needs_re_sign_in' } });
      if (current.accessToken && current.accessToken !== (call.rejectedAccessToken ?? (tokens as typeof current).accessToken)
        && (current.expiresAt == null || current.expiresAt > Date.now())) {
        return json({ success: true, result: { kind: 'current', tokens: current } });
      }
      const active = this.pending.get(key);
      if (active && !active.uncertain) return json({ success: true, result: { kind: 'wait' } });
      this.heads.set(key, current);
      this.pending.set(key, { opId });
      return json({ success: true, result: { kind: 'permit', tokens: current,
        permit: { grantId: 'fixture-grant', epoch: 'fixture-epoch', revision: 1, opId } } });
    }
    const head = this.heads.get(JSON.stringify(call.grant!.identity));
    const current = this.currentUntilRejected ? head ?? this.current : head;
    const rejectedCurrent = this.currentUntilRejected && (current as typeof this.current).accessToken === call.rejectedAccessToken;
    const result = this.admission === 'permit' && current && !rejectedCurrent ? { kind: 'current', tokens: current } : this.admission === 'permit' ? {
      kind: 'permit', permit: { grantId: 'fixture-grant', epoch: 'fixture-epoch', revision: 1, opId: call.grant!.opId },
      tokens: { refreshToken: this.permitRefreshToken },
    } : this.admission === 'current' ? { kind: 'current', tokens: this.current } : { kind: this.admission };
    await this.beforeAdmissionReply?.();
    return json({ success: true, result });
  }
}
