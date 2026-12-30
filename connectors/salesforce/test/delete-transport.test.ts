import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { Connection } from 'jsforce';
import { HttpApi } from 'jsforce/lib/http-api.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeleteTransport } from '../src/tools/delete-transport.js';

const origin = 'https://origin.invalid/record';
const proxyVars = ['https_proxy', 'http_proxy', 'HTTPS_PROXY', 'HTTP_PROXY'] as const;
const request = { method: 'DELETE', url: origin, headers: { Authorization: 'Bearer fixture-access' } } as const;
const user = randomUUID();
const password = `${randomUUID()}@%`;
const encoded = encodeURIComponent(password);
const basic = Buffer.from(`${user}:${password}`).toString('base64');

function containsFixture(value: unknown) {
  const text = inspect(value, { showHidden: true, depth: null, customInspect: false });
  return [user, password, encoded, basic, request.headers.Authorization].some(part => text.includes(part));
}

async function checkFailure(result: Promise<unknown>, originConnections = 0) {
  const error: unknown = await result.catch((reason: unknown) => reason);
  expect(error instanceof Error && error.message === 'Salesforce DELETE transport failed').toBe(true);
  expect(error instanceof Error && !('cause' in error) && !('code' in error)).toBe(true);
  expect(containsFixture(error)).toBe(false);
  expect(vi.mocked(tls.connect).mock.calls.length === 0).toBe(true);
  expect(vi.mocked(https.Agent.prototype.createConnection).mock.calls.length === originConnections).toBe(true);
}

function fixtureSocket(signal?: AbortSignal) {
  const socket = new net.Socket({ signal });
  const writes: string[] = [];
  let written!: (text: string) => void;
  const firstWrite = new Promise<string>(resolve => { written = resolve; });
  const waitingForTls = new Promise<void>(resolve => {
    socket.on('newListener', event => { if (event === 'secureConnect') resolve(); });
  });
  socket._read = () => {};
  socket._write = (chunk: Buffer, _encoding, done) => {
    const text = chunk.toString('latin1');
    writes.push(text);
    written(text);
    done();
  };
  return { socket, writes, firstWrite, waitingForTls };
}

beforeEach(() => {
  for (const name of proxyVars) vi.stubEnv(name, undefined);
  vi.stubEnv('HTTP_TIMEOUT', undefined);
  vi.spyOn(https.Agent.prototype, 'createConnection').mockImplementation(() => {
    throw new Error('Unmocked origin connection');
  });
  vi.spyOn(net, 'connect').mockImplementation(() => { throw new Error('Unmocked proxy connection'); });
  vi.spyOn(tls, 'connect').mockImplementation(() => { throw new Error('Unmocked TLS connection'); });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function mockSocks(scheme: string) {
  vi.stubEnv('HTTPS_PROXY', `${scheme}://proxy.invalid:1080`);
  const endpoint = fixtureSocket();
  vi.mocked(tls.connect).mockReturnValue(endpoint.socket as TLSSocket);
  let proxy!: ReturnType<typeof fixtureSocket>;
  vi.mocked(net.connect).mockImplementation((...args: unknown[]) => {
    const options = args[0] as net.TcpNetConnectOpts;
    expect(options).toMatchObject({ host: 'proxy.invalid', port: 1080 });
    proxy = fixtureSocket(options.signal);
    queueMicrotask(() => proxy.socket.emit('connect'));
    return proxy.socket;
  });
  return { endpoint, get proxy() { return proxy; } };
}

it.each(['socks://', 'ftp://proxy.invalid'])('fails closed on unusable proxy %s', async proxy => {
  vi.stubEnv('HTTPS_PROXY', proxy);
  const result = new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request);
  await expect(result).rejects.toThrow('proxy');
  expect(vi.mocked(net.connect).mock.calls.length === 0).toBe(true);
  expect(tls.connect).not.toHaveBeenCalled();
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
});

it('bounds malformed proxy input and invalid escapes before dialing', async () => {
  for (const proxy of [`https://${user}:${encoded}@[invalid`, `https://${user}:${encoded}%@proxy.invalid`]) {
    vi.stubEnv('HTTPS_PROXY', proxy);
    await checkFailure(new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request));
  }
  expect(vi.mocked(net.connect).mock.calls.length === 0).toBe(true);
});

it('keeps SOCKS negotiation details out of JSforce error logging and rejection', async () => {
  const route = mockSocks('socks5');
  vi.stubEnv('HTTPS_PROXY', `socks5://${user}:${encoded}@proxy.invalid:1080`);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const transport = new DeleteTransport(new AbortController().signal, () => undefined);
  const api = new HttpApi(new Connection({ logLevel: 'ERROR' }), { transport });
  const checked = checkFailure(api.request({ ...request, headers: { ...request.headers } }));
  await Promise.resolve();
  const greeting = await route.proxy.firstWrite;
  expect(greeting === '\x05\x02\x00\x02').toBe(true);
  route.proxy.socket.push(Buffer.from([5, 255]));
  await checked;
  expect(log.mock.calls.length === 1).toBe(true);
  expect(containsFixture(log.mock.calls)).toBe(false);
  expect(vi.mocked(net.connect).mock.calls.length === 1).toBe(true);
  expect(route.proxy.socket.destroyed).toBe(true);
  expect(route.endpoint.writes.length === 0).toBe(true);
  route.endpoint.socket.destroy();
});

it.each(['construction', 'network', 'response'])('replaces an untrusted %s error even with a cancellation message', async phase => {
  const error = Object.assign(new Error('Salesforce DELETE cancelled', { cause: new Error(password) }), {
    options: { headers: request.headers, proxy: { user, password: encoded } },
    code: basic,
    stack: password,
  });
  expect(containsFixture(error)).toBe(true);
  const endpoint = fixtureSocket();
  if (phase === 'construction') {
    vi.spyOn(https, 'request').mockImplementation(() => { throw error; });
  } else {
    vi.mocked(https.Agent.prototype.createConnection).mockReturnValue(endpoint.socket);
  }
  const result = new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request);
  const checked = checkFailure(result, phase === 'construction' ? 0 : 1);
  if (phase !== 'construction') {
    await endpoint.waitingForTls;
    if (phase === 'response') {
      endpoint.socket.emit('secureConnect');
      await endpoint.firstWrite;
      const received = once(endpoint.socket, 'data');
      endpoint.socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n['));
      await received;
    }
    endpoint.socket.destroy(error);
  }
  await checked;
  expect(endpoint.writes.length === (phase === 'response' ? 1 : 0)).toBe(true);
  expect(vi.mocked(net.connect).mock.calls.length === 0).toBe(true);
  endpoint.socket.destroy();
});

it.each(['socks', 'socks5'])('sends one DELETE through %s with proxy DNS and no redirect', async scheme => {
  const route = mockSocks(scheme);
  const result = new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request);
  await Promise.resolve();
  expect(await route.proxy.firstWrite).toBe('\x05\x01\x00');
  route.proxy.socket.push(Buffer.from([5, 0]));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(route.proxy.writes[1]).toBe('\x05\x01\x00\x03\x0eorigin.invalid\x01\xbb');
  route.proxy.socket.push(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  await route.endpoint.waitingForTls;
  expect(tls.connect).toHaveBeenCalledWith({ socket: route.proxy.socket, servername: 'origin.invalid' });
  expect(route.endpoint.writes).toEqual([]);
  route.endpoint.socket.emit('secureConnect');
  const write = await route.endpoint.firstWrite;
  expect(write).toMatch(/^DELETE \/record HTTP\/1\.1/);
  expect(write.includes(`Authorization: ${request.headers.Authorization}`)).toBe(true);
  route.endpoint.socket.push(Buffer.from('HTTP/1.1 302 Found\r\nLocation: https://other.invalid/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
  await expect(result).resolves.toMatchObject({ statusCode: 302 });
  expect(route.endpoint.writes.length === 1 && route.endpoint.writes[0] === write).toBe(true);
  expect(net.connect).toHaveBeenCalledTimes(1);
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
  route.proxy.socket.destroy();
});

it.each(['socks', 'socks5'])('closes the pending %s handshake on cancellation', async scheme => {
  const route = mockSocks(scheme);
  const controller = new AbortController();
  const cancelled = new Error('Cancelled before the write');
  const result = new DeleteTransport(controller.signal, () => controller.signal.aborted ? cancelled : undefined).httpRequest(request);
  const rejected = expect(result).rejects.toBe(cancelled);
  await Promise.resolve();
  await route.proxy.firstWrite;
  controller.abort();
  await rejected;
  expect(route.proxy.socket.destroyed).toBe(true);
  expect(net.connect).toHaveBeenCalledTimes(1);
  expect(tls.connect).not.toHaveBeenCalled();
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
  expect(route.endpoint.writes).toEqual([]);
  route.endpoint.socket.destroy();
});

it.each(['TLS', 'partial body'])('enforces total HTTP_TIMEOUT during %s', async phase => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('HTTP_TIMEOUT', '100');
  const endpoint = fixtureSocket();
  vi.mocked(https.Agent.prototype.createConnection).mockReturnValue(endpoint.socket);
  const controller = new AbortController();
  const result = new DeleteTransport(controller.signal, () => controller.signal.aborted ? new Error('Cancelled') : undefined).httpRequest(request);
  const rejected = expect(result).rejects.toThrow('Salesforce DELETE timed out');
  await endpoint.waitingForTls;
  await vi.advanceTimersByTimeAsync(60);
  if (phase === 'partial body') {
    endpoint.socket.emit('secureConnect');
    await endpoint.firstWrite;
    const received = once(endpoint.socket, 'data');
    endpoint.socket.push(Buffer.from('HTTP/1.1 421 Misdirected Request\r\nContent-Length: 20\r\n\r\n['));
    await received;
    controller.abort();
  }
  await vi.advanceTimersByTimeAsync(39);
  expect(endpoint.socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(endpoint.socket.destroyed).toBe(true);
  endpoint.socket.emit('secureConnect');
  expect(endpoint.writes).toHaveLength(phase === 'TLS' ? 0 : 1);
});

function mockProxy() {
  proxyVars.forEach((name, index) => {
    vi.stubEnv(name, `http://${user}:${encoded}@proxy-${index}.invalid:8080`);
  });
  let proxy!: ReturnType<typeof fixtureSocket>;
  const connect = vi.mocked(net.connect).mockImplementation((...args: unknown[]) => {
    const options = args[0] as net.TcpNetConnectOpts;
    expect(options).toMatchObject({ host: 'proxy-0.invalid', port: 8080 });
    proxy = fixtureSocket(options.signal);
    return proxy.socket;
  });
  return { get socket() { return proxy; }, connect };
}

it.each(['cancellation', 'changed grant'])('sends zero origin bytes when %s arrives before TLS', async change => {
  const endpoint = fixtureSocket();
  vi.mocked(https.Agent.prototype.createConnection).mockReturnValue(endpoint.socket);
  const controller = new AbortController();
  const failedCheck = new Error('The verified attempt is no longer current');
  let changed = false;
  const transport = new DeleteTransport(controller.signal, () => changed || controller.signal.aborted ? failedCheck : undefined);
  const result = transport.httpRequest(request);
  const rejected = expect(result).rejects.toBe(failedCheck);
  await endpoint.waitingForTls;
  expect(endpoint.writes).toEqual([]);
  if (change === 'cancellation') controller.abort();
  else changed = true;
  endpoint.socket.emit('secureConnect');
  await rejected;
  expect(endpoint.socket.destroyed).toBe(true);
  expect(endpoint.writes).toEqual([]);
});

it('cancels the pending CONNECT and opens no origin socket', async () => {
  const proxy = mockProxy();
  const controller = new AbortController();
  const cancelled = new Error('Cancelled before the write');
  const result = new DeleteTransport(controller.signal, () => controller.signal.aborted ? cancelled : undefined).httpRequest(request);
  const rejected = expect(result).rejects.toBe(cancelled);
  await Promise.resolve();
  expect(await proxy.socket.firstWrite).toMatch(/^CONNECT origin\.invalid:443 HTTP\/1\.1/);
  controller.abort();
  await rejected;
  expect(proxy.socket.socket.destroyed).toBe(true);
  expect(proxy.connect).toHaveBeenCalledTimes(1);
  expect(tls.connect).not.toHaveBeenCalled();
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
});

it('rejects a proxy 401 without forwarding it as an origin response', async () => {
  const proxy = mockProxy();
  const result = new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request);
  const rejected = expect(result).rejects.toThrow('proxy tunnel was refused');
  await Promise.resolve();
  await proxy.socket.firstWrite;
  const body = '[{"errorCode":"INVALID_SESSION_ID","message":"Fixture rejection"}]';
  proxy.socket.socket.push(Buffer.from(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
  await rejected;
  expect(proxy.connect).toHaveBeenCalledTimes(1);
  expect(tls.connect).not.toHaveBeenCalled();
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
});

it('logs only the HTTPS proxy origin and sends authentication only on CONNECT', async () => {
  const require = createRequire(import.meta.url);
  const debug = createRequire(require.resolve('https-proxy-agent'))('debug');
  const log = vi.spyOn(debug, 'log').mockImplementation(() => {});
  const previous = debug.disable();
  try {
    debug.enable('https-proxy-agent');
    vi.stubEnv('HTTPS_PROXY', `https://${user}:${encoded}@proxy.invalid:8443/${user}`);
    const proxy = fixtureSocket();
    vi.mocked(tls.connect).mockReturnValue(proxy.socket as TLSSocket);
    const result = new DeleteTransport(new AbortController().signal, () => undefined).httpRequest(request);
    const rejected = expect(result).rejects.toThrow('proxy tunnel was refused');
    const connect = await proxy.firstWrite;
    expect(connect.includes(`Proxy-Authorization: Basic ${basic}`)).toBe(true);
    expect(connect.includes(request.headers.Authorization)).toBe(false);
    proxy.socket.push(Buffer.from('HTTP/1.1 403 Forbidden\r\n\r\n'));
    await rejected;
    expect(log.mock.calls.some(args => inspect(args).includes('https://proxy.invalid:8443/'))).toBe(true);
    expect(containsFixture(log.mock.calls)).toBe(false);
    expect(vi.mocked(tls.connect).mock.calls.length === 1).toBe(true);
    expect(vi.mocked(net.connect).mock.calls.length === 0).toBe(true);
    expect(vi.mocked(https.Agent.prototype.createConnection).mock.calls.length === 0).toBe(true);
  } finally {
    debug.enable(previous);
  }
});

it('separates proxy credentials from the single origin DELETE and keeps its late response', async () => {
  const proxy = mockProxy();
  const endpoint = fixtureSocket();
  vi.mocked(tls.connect).mockReturnValue(endpoint.socket as TLSSocket);
  const controller = new AbortController();
  const transport = new DeleteTransport(controller.signal, () => controller.signal.aborted ? new Error('Cancelled') : undefined);
  const result = transport.httpRequest(request);
  await Promise.resolve();
  const connect = await proxy.socket.firstWrite;
  expect(connect).toMatch(/^CONNECT origin\.invalid:443 HTTP\/1\.1/);
  expect(connect.includes(`Proxy-Authorization: Basic ${basic}`)).toBe(true);
  expect(connect.includes(request.headers.Authorization)).toBe(false);
  proxy.socket.socket.push(Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'));
  await endpoint.waitingForTls;
  expect(tls.connect).toHaveBeenCalledWith(expect.objectContaining({ socket: proxy.socket.socket, servername: 'origin.invalid' }));
  expect(endpoint.writes).toEqual([]);
  endpoint.socket.emit('secureConnect');
  const write = await endpoint.firstWrite;
  expect(write).toMatch(/^DELETE \/record HTTP\/1\.1/);
  expect(write.includes(`Authorization: ${request.headers.Authorization}`)).toBe(true);
  expect(write.includes('Proxy-Authorization')).toBe(false);
  controller.abort();
  endpoint.socket.push(Buffer.from('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n'));
  await expect(result).resolves.toMatchObject({ statusCode: 204 });
  expect(() => transport.httpRequest(request)).toThrow('one Salesforce DELETE');
  expect(endpoint.writes.length === 1 && endpoint.writes[0] === write).toBe(true);
  expect(proxy.connect).toHaveBeenCalledTimes(1);
  proxy.socket.socket.destroy();
});
