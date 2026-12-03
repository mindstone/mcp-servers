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

describe('Mixmax reply bounds before validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setApiToken('');
  });

  it('refuses a reply with more array elements than the bound, before zod sees it', async () => {
    const { parseApiResponse } = await import('../src/utils.js');
    const { z } = await import('zod');
    const { MAX_RESPONSE_ARRAY_ELEMENTS } = await import('../src/types.js');
    const schema = z.object({ results: z.array(z.object({ _id: z.string() })) });
    const safeParse = vi.spyOn(schema, 'safeParse');
    const dense = { results: new Array(MAX_RESPONSE_ARRAY_ELEMENTS + 1).fill(0) };
    expect(() => parseApiResponse(schema, dense, 'sequences')).toThrow(
      expect.objectContaining({ code: 'RESPONSE_TOO_LARGE' }),
    );
    expect(safeParse).not.toHaveBeenCalled();
  });

  it('counts nested arrays toward the bound', async () => {
    const { parseApiResponse } = await import('../src/utils.js');
    const { z } = await import('zod');
    const { MAX_RESPONSE_ARRAY_ELEMENTS } = await import('../src/types.js');
    const half = Math.ceil(MAX_RESPONSE_ARRAY_ELEMENTS / 2) + 1;
    const nested = { a: [{ b: new Array(half).fill(1) }], c: { d: new Array(half).fill(1) } };
    expect(() => parseApiResponse(z.unknown(), nested, 'reports')).toThrow(
      expect.objectContaining({ code: 'RESPONSE_TOO_LARGE' }),
    );
  });

  it('still validates a reply within the bound', async () => {
    const { parseApiResponse } = await import('../src/utils.js');
    const { z } = await import('zod');
    const schema = z.object({ results: z.array(z.number()) });
    expect(parseApiResponse(schema, { results: new Array(10_000).fill(1) }, 'reports').results).toHaveLength(10_000);
  });

  it('cancels an error reply without reading its body', async () => {
    setApiToken('test-token');
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (pulled > 64) controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 500 })));
    await expect(mixmaxFetch('/sequences')).rejects.toMatchObject({ code: 'API_ERROR' });
    expect(pulled).toBeLessThanOrEqual(2);
  });
});
