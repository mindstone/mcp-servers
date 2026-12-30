import { once } from 'node:events';
import https from 'node:https';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import tls, { TLSSocket } from 'node:tls';
import { Agent, type AgentConnectOpts } from 'agent-base';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksClient } from 'socks';
import type { HttpRequest, HttpResponse } from 'jsforce';
import { Transport } from 'jsforce/lib/transport.js';
import { StreamPromise } from 'jsforce/lib/util/promise.js';

// Own the socket before negotiation so Stop can interrupt both TCP and SOCKS.
// Both supported SOCKS schemes resolve the Salesforce hostname at the proxy.
class SocksTunnel extends Agent {
  constructor(private readonly proxy: URL, private readonly signal: AbortSignal, private readonly timeout: number) {
    super();
  }

  override async connect(_request: unknown, { host, port }: AgentConnectOpts) {
    if (!host) throw new Error('Missing Salesforce origin');
    const proxy = {
      host: this.proxy.hostname.replace(/^\[|\]$/g, ''),
      port: Number(this.proxy.port || 1080),
      type: 5 as const,
      userId: decodeURIComponent(this.proxy.username),
      password: decodeURIComponent(this.proxy.password),
    };
    this.signal.throwIfAborted();
    const socket = net.connect({ host: proxy.host, port: proxy.port, signal: this.signal });
    try {
      await once(socket, 'connect');
      this.signal.throwIfAborted();
      await SocksClient.createConnection({
        command: 'connect', proxy, destination: { host, port }, existing_socket: socket, timeout: this.timeout,
      });
      this.signal.throwIfAborted();
      return tls.connect({ socket, servername: host });
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
}

function proxyAgent(value: string | undefined, signal: AbortSignal, timeout: number) {
  if (!value) return false;
  const proxy = new URL(value);
  if (!proxy.hostname) return new Error('Missing Salesforce DELETE proxy host');
  if (proxy.protocol === 'socks:' || proxy.protocol === 'socks5:') return new SocksTunnel(proxy, signal, timeout);
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    return new Error('Unsupported Salesforce DELETE proxy protocol');
  }
  // The agent logs its constructor URL. Supply authentication only for CONNECT.
  const headers: Record<string, string> = {};
  if (proxy.username || proxy.password) {
    const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
  }
  return new HttpsProxyAgent(new URL(proxy.origin), { signal, headers });
}

// Undici Fetch can resend a bodyless DELETE on 421 inside a single JSforce
// call, below its retry settings and outside the connector's cancellation check.
export class DeleteTransport extends Transport {
  private started = false;

  constructor(private readonly signal: AbortSignal, private readonly checkSend: () => Error | undefined) {
    super();
  }

  override httpRequest({ method, url, headers }: HttpRequest): StreamPromise<HttpResponse> {
    if (this.started || method !== 'DELETE') throw new Error('Expected one Salesforce DELETE per verified attempt');
    this.started = true;
    return StreamPromise.create(() => ({
      // HttpApi expects a stream even though this DELETE has no request body.
      stream: new PassThrough().end(),
      promise: this.send(url, headers),
    }));
  }

  private async send(url: string, headers: HttpRequest['headers']): Promise<HttpResponse> {
    const failure = this.checkSend();
    if (failure) throw failure;

    const env = process.env;
    const proxy = env.https_proxy ?? env.http_proxy ?? env.HTTPS_PROXY ?? env.HTTP_PROXY;
    const timeoutMs = env.HTTP_TIMEOUT ? parseInt(env.HTTP_TIMEOUT, 10) : 1_800_000;
    const pendingProxy = new AbortController();
    let localFailure: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let admitted = false;
    let detachStop = () => {};

    try {
      const agent = proxyAgent(proxy, pendingProxy.signal, timeoutMs);
      if (agent instanceof Error) {
        localFailure = agent;
        throw agent;
      }
      const request = https.request(url, { method: 'DELETE', headers, agent });
      return await new Promise<HttpResponse>((resolve, reject) => {
        // Only errors created here or supplied by the trusted send check may
        // reach JSforce's logger. Record identity before teardown emits errors.
        const rejectLocal = (error: Error) => {
          localFailure ??= error;
          reject(localFailure);
        };
        const stop = (error: Error) => {
          rejectLocal(error);
          request.destroy(error);
          pendingProxy.abort();
        };
        const onAbort = () => stop(this.checkSend() ?? new Error('Salesforce DELETE cancelled'));
        detachStop = () => this.signal.removeEventListener('abort', onAbort);

        request.once('error', reject);
        request.once('proxyConnect', ({ statusCode }: { statusCode: number }) => {
          // The agent can replay failed CONNECT responses on a synthetic socket.
          if (statusCode !== 200) stop(new Error('Salesforce DELETE proxy tunnel was refused'));
        });
        request.once('socket', socket => {
          // A bodyless request sends its headers at end(). Keep the final
          // grant check and dispatch in the same turn after origin TLS.
          const release = () => {
            if (request.destroyed || admitted) return;
            const stale = this.checkSend();
            if (stale) return stop(stale);
            admitted = true;
            detachStop();
            request.end();
          };
          if (socket instanceof TLSSocket && socket.authorized) release();
          else socket.once('secureConnect', release);
        });
        request.once('response', response => {
          const { statusCode } = response;
          if (!admitted || statusCode === undefined) {
            response.destroy();
            rejectLocal(new Error('Salesforce DELETE received no verified origin response'));
            return;
          }
          let body = '';
          response.setEncoding('utf8');
          response.on('data', chunk => { body += chunk; });
          response.once('error', reject);
          response.once('end', () => {
            if (!response.complete) {
              rejectLocal(new Error('Salesforce DELETE response was incomplete'));
              return;
            }
            const headers: HttpResponse['headers'] = {};
            for (const [name, value] of Object.entries(response.headers)) {
              if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
            }
            resolve({ statusCode, headers, body });
          });
        });

        timer = setTimeout(() => stop(new Error('Salesforce DELETE timed out')), timeoutMs);
        this.signal.addEventListener('abort', onAbort, { once: true });
        if (this.signal.aborted) onAbort();
      });
    } catch (error) {
      pendingProxy.abort();
      if (localFailure && error === localFailure) throw localFailure;
      throw new Error('Salesforce DELETE transport failed');
    } finally {
      detachStop();
      clearTimeout(timer);
    }
  }
}
