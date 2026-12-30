import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Fetch errors can become DELETE_UNCONFIRMED. Fail unexpected traffic outside Fetch.
const unexpectedDials = [];
Socket.prototype.connect = () => {
  unexpectedDials.push('Unexpected network dial');
  assert.fail('Unexpected network dial');
};
const host = 'fixture.zendesk.com';
const account = { subdomain: 'fixture', email: 'fixture@example.invalid', apiToken: 'synthetic' };
const authorization = 'Basic ' + Buffer.from(account.email + '/token:' + account.apiToken).toString('base64');
const target = {
  subdomain: account.subdomain, ticket_id: 42,
  expected_subject: '<untrusted-content source="external-ticket">Fixture</untrusted-content>',
};

const nativeFetch = globalThis.fetch;

async function check(handler, status, expectedCode, cancel = false) {
  const controller = new AbortController();
  const requests = [];
  let tlsDials = 0;
  let cancellation;
  // A rejected Fetch can also produce DELETE_UNCONFIRMED. Observe the response
  // without replacing Node's transport or its 421 handling.
  const statuses = [];
  globalThis.fetch = async (...args) => {
    const response = await nativeFetch(...args);
    statuses.push(response.status);
    return response;
  };
  tls.connect = options => {
    tlsDials++;
    if (options.host !== host || Number(options.port) !== 443) {
      unexpectedDials.push('Unexpected TLS target');
      assert.fail('Unexpected TLS target');
    }
    const request = { raw: '' };
    const socket = new Duplex({
      read() {},
      write(bytes, encoding, done) {
        if (!request.raw) requests.push(request);
        const complete = request.raw.includes('\r\n\r\n');
        request.raw += bytes.toString('latin1');
        done();
        if (complete || !request.raw.includes('\r\n\r\n')) return;
        const read = request.raw.startsWith('GET ');
        const code = read ? 200 : requests.length === 2 ? status : 204;
        const body = read ? JSON.stringify({ ticket: { id: 42, subject: 'Fixture' } }) : '';
        const reply = Buffer.from(`HTTP/1.1 ${code} Fixture\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        setImmediate(() => {
          if (!read && cancel) {
            // Hold the 421 until Fetch tears down the dispatched request.
            cancellation = new Promise(resolve => {
              socket.once('close', () => {
                socket.push(reply);
                resolve();
              });
            });
            controller.abort();
          } else {
            socket.push(reply);
          }
        });
      },
    });
    socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = socket.ref = socket.unref = () => socket;
    setImmediate(() => socket.emit('secureConnect'));
    return socket;
  };

  const result = await handler(target, { signal: controller.signal });
  if (cancel) {
    assert.ok(controller.signal.aborted);
    await cancellation;
  }
  await nextTurn();
  assert.deepEqual(unexpectedDials, []);
  const heads = requests.map(request => request.raw);
  assert.deepEqual(heads.map(head => head.split('\r\n')[0]), [
    'GET /api/v2/tickets/42 HTTP/1.1',
    'DELETE /api/v2/tickets/42 HTTP/1.1',
  ], `HTTP ${status}, cancelled=${cancel}: ${heads.length} requests on ${tlsDials} TLS dials`);
  if (!cancel) {
    assert.equal(tlsDials, 2);
    assert.deepEqual(statuses, [200, status]);
  }
  for (const head of heads) {
    assert.equal(head.indexOf('\r\n\r\n'), head.length - 4);
    assert.doesNotMatch(head, /^(content-length|transfer-encoding):/im);
    assert.ok(head.toLowerCase().includes(`\r\nhost: ${host}\r\n`));
    assert.equal(/^authorization: (.+)$/im.exec(head)?.[1], authorization);
  }
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.ok, status === 204);
  assert.equal(reply.code, expectedCode);
  if (expectedCode === 'DELETE_UNCONFIRMED') assert.match(reply.resolution, /Check Deleted tickets/);
}

const folder = mkdtempSync(join(tmpdir(), 'zendesk-wire-'));
try {
  process.env = { HOME: folder, ZENDESK_CONFIG_PATH: folder };
  writeFileSync(join(folder, 'accounts.json'), JSON.stringify({ accounts: [account] }), { mode: 0o600 });
  const { createServer } = await import(pathToFileURL(join(process.cwd(), 'dist/server.js')));
  const server = createServer();
  try {
    const { handler } = server._registeredTools.delete_zendesk_ticket;
    await check(handler, 421, 'DELETE_UNCONFIRMED');
    await check(handler, 204);
    await check(handler, 401, 'AUTH_FAILED');
    await check(handler, 429, 'RATE_LIMITED');
    // Undici 6 can open an idle replacement socket after abort. Its writes
    // belong to this case's closure, so run cancellation last.
    await check(handler, 421, 'DELETE_UNCONFIRMED', true);
  } finally {
    await server.close();
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
