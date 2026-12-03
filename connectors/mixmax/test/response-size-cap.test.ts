/**
 * A Mixmax reply larger than MAX_RESPONSE_BYTES is refused before it is parsed,
 * so an oversized or malformed body cannot exhaust the connector's memory.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setApiToken } from '../src/auth.js';
import { mixmaxFetch } from '../src/client.js';
import { MAX_RESPONSE_BYTES } from '../src/types.js';

function stubReply(body: BodyInit, headers: Record<string, string> = {}): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers })));
}

describe('Mixmax response size cap', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setApiToken('');
  });

  it('parses a reply under the cap', async () => {
    setApiToken('test-token');
    stubReply(JSON.stringify({ results: [{ _id: 'a' }] }));
    await expect(mixmaxFetch('/sequences')).resolves.toEqual({ results: [{ _id: 'a' }] });
  });

  it('refuses a streamed reply that passes the cap', async () => {
    setApiToken('test-token');
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent > MAX_RESPONSE_BYTES * 2) controller.close();
      },
    });
    stubReply(stream);
    await expect(mixmaxFetch('/messages')).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(sent).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + 2 * chunk.byteLength);
  });

  it('refuses a reply whose declared length is over the cap without reading it', async () => {
    setApiToken('test-token');
    stubReply('{}', { 'content-length': String(MAX_RESPONSE_BYTES + 1) });
    await expect(mixmaxFetch('/messages')).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });
});
