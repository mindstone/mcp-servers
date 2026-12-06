import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FakeBridge, type BridgeCall } from '../../../packages/connector-renewal-client/test/fake-bridge.js';
import { mswServer } from './helpers/setup.js';

let directory: string;
beforeEach(() => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salesforce-newer-signin-'));
  vi.stubEnv('SALESFORCE_CONFIG_DIR', directory);
  vi.stubEnv('SALESFORCE_CLIENT_ID', 'client');
  vi.stubEnv('SALESFORCE_CLIENT_SECRET', 'fixture');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each(['', 'permit', 'legacy'])('three tool calls recover from a superseded cached sign-in (%s)', async mode => {
  await checkNewerSignIn(mode, false);
});

it.each(['', 'permit', 'legacy'])('a retained save uses the replacement sign-in before running the next tool (%s)', async mode => {
  await checkNewerSignIn(mode, true);
});

it.each(['', 'permit'])('a temporary refresh failure drops the superseded connection (%s)', async mode => {
  await checkNewerSignIn(mode, false, true);
});

async function checkNewerSignIn(mode: string, retainedSave: boolean, temporary = false) {
  const bridge = new FakeBridge(directory);
  bridge.admission = mode;
  vi.stubEnv('MCP_RENEWAL_COORDINATOR_STATE', mode ? bridge.statePath : '');
  const auth = await import('../src/auth.js');
  const accountId = 'jane.example_com';
  const baseline = { access_token: 'old-access', refresh_token: 'old-refresh',
    instance_url: 'https://acme.salesforce.com', username: 'jane@example.com' };
  const replacement = { ...baseline, access_token: 'replacement-access', refresh_token: 'replacement-refresh' };
  auth.saveToken(accountId, baseline);
  auth.saveAccounts({ accounts: [{ id: accountId, username: baseline.username,
    instance_url: baseline.instance_url, is_sandbox: false, connected_at: new Date().toISOString() }] });
  const { getConnection } = await import('../src/client.js');
  const cached = await getConnection(accountId);
  if (!retainedSave) auth.saveToken(accountId, replacement);

  const refreshRequests: Array<string | null> = [];
  const apiRequests: Array<string | null> = [];
  let replacementExpired = false;
  mswServer.use(
    http.post('http://127.0.0.1:12345/credentials/renewal', async ({ request }) => {
      const body = await request.text();
      const call = JSON.parse(body) as BridgeCall;
      const response = await bridge.fetch(request.url, { body });
      // This host grants the credential presented by the connector, so the
      // provider fake can detect any reuse of the superseded refresh token.
      if (mode === 'permit' && call.op === 'beforeRefresh') {
        return HttpResponse.json({ success: true, result: { kind: 'permit',
          permit: { grantId: 'fixture-grant', epoch: 'fixture-epoch', revision: 1, opId: call.grant!.opId },
          tokens: call.grant!.tokens } });
      }
      return response;
    }),
    http.post('https://login.salesforce.com/services/oauth2/token', async ({ request }) => {
      const presented = new URLSearchParams(await request.text()).get('refresh_token');
      refreshRequests.push(presented);
      // The first old-token refresh still succeeds, as it can at the provider
      // during a reconnect. Only the replacement can refresh after that.
      if (refreshRequests.length === 1 && presented === 'old-refresh') {
        if (temporary) return HttpResponse.json({}, { status: 503 });
        return HttpResponse.json({ access_token: 'superseded-access', refresh_token: 'superseded-refresh' });
      }
      if (presented === 'replacement-refresh') {
        return HttpResponse.json({ access_token: 'renewed-access', refresh_token: 'renewed-refresh' });
      }
      return HttpResponse.json({ error: 'invalid_grant', error_description: 'expired access/refresh token' }, { status: 400 });
    }),
    http.get('https://acme.salesforce.com/services/data/*/query', ({ request }) => {
      const presented = request.headers.get('authorization');
      apiRequests.push(presented);
      if (presented === 'Bearer renewed-access' || presented === 'Bearer replacement-access' && !replacementExpired) {
        return HttpResponse.json({ totalSize: 0, done: true, records: [] });
      }
      return HttpResponse.json([{ message: 'Session expired', errorCode: 'INVALID_SESSION_ID' }], { status: 401 });
    }),
  );
  const { registerQueryTools } = await import('../src/tools/query.js');
  let query!: (args: { query: string }, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;
  registerQueryTools({ registerTool: (name: string, _schema: unknown, handler: typeof query) => {
    if (name === 'salesforce_query') query = handler;
  } } as unknown as McpServer);
  const callTool = async () => JSON.parse((await query({ query: 'SELECT Id FROM Account' }, {})).content[0].text);

  if (retainedSave) {
    vi.spyOn(auth, 'saveToken').mockImplementationOnce(() => { throw Object.assign(new Error('fixture save failure'), { code: 'EIO' }); });
  }
  expect(await callTool()).toEqual(retainedSave
    ? { ok: false, error: 'Could not save the renewed Salesforce sign-in', code: 'TOKEN_SAVE_FAILED',
        resolution: 'The request did not run. Try it again. Check that the credentials folder is writable, or Salesforce may need reconnecting after a restart.' }
    : { ok: false, error: 'Salesforce sign-in renewal is temporarily unavailable', code: 'TEMPORARY_AUTH_ERROR',
        resolution: 'Try again in a moment.' });
  expect(refreshRequests).toEqual(['old-refresh']);
  expect(auth.loadToken(accountId)?.refresh_token).toBe(retainedSave ? 'old-refresh' : 'replacement-refresh');
  if (retainedSave) auth.saveToken(accountId, replacement);

  apiRequests.length = 0;
  expect(await callTool()).toMatchObject({ ok: true });
  expect(apiRequests).toEqual(['Bearer replacement-access']);
  expect(await getConnection(accountId)).not.toBe(cached);
  expect(auth.loadToken(accountId)?.refresh_token).toBe('replacement-refresh');

  replacementExpired = true;
  expect(await callTool()).toMatchObject({ ok: true });
  expect(apiRequests).toEqual(['Bearer replacement-access', 'Bearer replacement-access', 'Bearer renewed-access']);
  expect(refreshRequests).toEqual(['old-refresh', 'replacement-refresh']);
  expect(auth.loadToken(accountId)?.refresh_token).toBe('renewed-refresh');
}
