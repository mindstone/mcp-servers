import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { z } from 'zod';

const Tokens = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().finite().nullable().optional(),
});
const Permit = z.object({
  grantId: z.string().min(1), epoch: z.string().min(1),
  revision: z.number().int().nonnegative().safe(), opId: z.string().uuid(),
}).strict();
const Outcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('success'), tokens: Tokens }).strict(),
  z.object({ kind: z.literal('not_dispatched') }).strict(),
  z.object({ kind: z.literal('rejected') }).strict(),
  z.object({ kind: z.literal('uncertain') }).strict(),
]);
const BeforeRefresh = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current'), tokens: Tokens }).strict(),
  z.object({ kind: z.literal('permit'), permit: Permit, tokens: Tokens.partial() }).strict(),
  z.object({ kind: z.literal('wait'), publication: Permit.extend({ outcome: Outcome }).optional() }).strict(),
  z.object({ kind: z.literal('needs_re_sign_in') }).strict(),
  z.object({ kind: z.literal('legacy') }).strict(),
]);
type Identity = { provider: 'slack'; relativePath: string };
export type RenewalPermit = z.infer<typeof Permit>;
export type RenewalOutcome = z.infer<typeof Outcome>;

/** A configured but unavailable coordinator always waits; it never grants a local refresh. */
export function createConnectorRenewalClient(statePath: string) {
  const post = async (body: unknown): Promise<unknown> => {
    if ((await fs.lstat(statePath)).isSymbolicLink()) throw new Error('Coordinator state refused');
    const file = await fs.open(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let state: { port: number; token: string };
    try {
      const stat = await file.stat();
      const target = await fs.stat(await fs.realpath(statePath));
      if (!stat.isFile() || stat.dev !== target.dev || stat.ino !== target.ino) throw new Error('Coordinator state refused');
      const buffer = Buffer.alloc(65537);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 65536) throw new Error('Coordinator state refused');
      state = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[\x21-\x7e]+$/) })
        .parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    } finally { await file.close(); }
    const response = await globalThis.fetch(`http://127.0.0.1:${state.port}/credentials/renewal`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Renewal coordinator unavailable');
    return z.object({ success: z.literal(true), result: z.unknown() }).parse(await response.json()).result;
  };
  return {
    async beforeRefresh(grant: { identity: Identity; tokens: z.infer<typeof Tokens>; opId: string }) {
      try { return BeforeRefresh.parse(await post({ op: 'beforeRefresh', grant })); }
      catch {
        console.error('[slack-mcp] Renewal coordinator admission unavailable; waiting.');
        return { kind: 'wait' as const };
      }
    },
    async publishRefresh(identity: Identity, permit: RenewalPermit, outcome: RenewalOutcome) {
      try {
        return z.enum(['published', 'wait', 'needs_re_sign_in', 'conflict', 'invalid']).parse(await post({
          op: 'publishRefresh', identity, publication: { ...permit, outcome },
        }));
      } catch {
        console.error('[slack-mcp] Renewal coordinator publication unavailable; waiting.');
        return 'wait' as const;
      }
    },
  };
}
