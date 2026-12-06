import { FakeBridge, json, type BridgeCall } from './fake-bridge.js';

/** Host fixture with the same conditional refresh-token write rule as the host route. */
export class ConditionalBridge extends FakeBridge {
  stored = 'initial-refresh';
  permitRefreshToken?: string;
  loseSaveAcknowledgement = false;
  readonly attempts: Array<{ refreshToken: string; replaces?: string[] }> = [];

  override async fetch(url: string, init?: RequestInit): Promise<Response> {
    const pathname = new URL(url).pathname;
    if (pathname === '/credentials/renewal') {
      const call = JSON.parse(String(init?.body)) as BridgeCall;
      this.calls.push(call);
      if (call.op === 'publishRefresh') return json({ success: true, result: this.publication });
      return json({ success: true, result: this.admission === 'permit' ? {
        kind: 'permit', tokens: this.permitRefreshToken ? { refreshToken: this.permitRefreshToken } : call.grant!.tokens,
        permit: { grantId: 'fixture-grant', epoch: 'fixture-epoch', revision: 1, opId: call.grant!.opId },
      } : { kind: this.admission } });
    }
    const input = JSON.parse(String(init?.body)) as { refreshToken: string; replaces?: string[] };
    if (pathname.endsWith('/update-refresh-token')) {
      this.attempts.push(input);
      if (input.replaces !== undefined && !input.replaces.includes(this.stored) && this.stored !== input.refreshToken) {
        return json({ success: false, code: 'superseded', error: 'A newer sign-in replaced this one.' }, 409);
      }
      if (!this.saveSucceeds) return json({ success: false, error: 'Save unavailable.' }, 503);
    }
    this.stored = input.refreshToken;
    this.saves.push(input.refreshToken);
    if (this.loseSaveAcknowledgement) {
      this.loseSaveAcknowledgement = false;
      throw new Error('Fixture acknowledgement lost');
    }
    return json({ success: true });
  }
}
