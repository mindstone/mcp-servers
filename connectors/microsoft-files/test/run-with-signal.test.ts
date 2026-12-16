import { describe, expect, it, vi } from 'vitest';
import { abortableSignal, buildErrorResponse, runWithSignal } from '../src/utils.js';
import { callGraph, callGraphPerRequest } from '../src/client.js';

// A configured Graph client, so a call reaches its work unless something
// stops it first (an unconfigured one would throw before). The work below
// never uses it, so nothing is read from this directory or sent anywhere.
vi.hoisted(() => {
  process.env.MS_CONFIG_DIR = '/nonexistent/ms-config';
  process.env.MS_CLIENT_ID = 'test-client-id';
});

describe('runWithSignal', () => {
  it('resolves with the promise value when the signal does not fire', async () => {
    const ac = new AbortController();
    const promise = Promise.resolve('value');
    await expect(runWithSignal(promise, ac.signal)).resolves.toBe('value');
  });

  it('rejects with the abort reason when the caller signal fires first', async () => {
    const ac = new AbortController();
    const reason = new Error('caller cancelled');
    const slow = new Promise<string>(() => {
      // never resolves
    });
    const wrapped = runWithSignal(slow, ac.signal);
    ac.abort(reason);
    await expect(wrapped).rejects.toBe(reason);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const ac = new AbortController();
    const reason = new Error('already aborted');
    ac.abort(reason);
    const slow = new Promise<string>(() => {
      // never resolves
    });
    await expect(runWithSignal(slow, ac.signal)).rejects.toBe(reason);
  });

  it('does not throw when the underlying promise rejects after the signal aborts', async () => {
    const ac = new AbortController();
    let rejectInner: (err: unknown) => void = () => {};
    const inner = new Promise<string>((_resolve, reject) => {
      rejectInner = reject;
    });
    const wrapped = runWithSignal(inner, ac.signal);
    ac.abort(new Error('abort first'));
    await expect(wrapped).rejects.toThrow('abort first');
    rejectInner(new Error('late failure'));
    await new Promise((r) => setImmediate(r));
  });
});

describe('abortableSignal composes caller + cohort timeout', () => {
  it('aborts when the caller signal aborts before the timeout', async () => {
    const caller = new AbortController();
    const composed = abortableSignal(caller.signal);
    expect(composed.aborted).toBe(false);
    caller.abort(new Error('caller'));
    await Promise.resolve();
    expect(composed.aborted).toBe(true);
  });

  it('rejects when the composed signal timeout fires before the inner promise', async () => {
    const timeoutSignal = AbortSignal.timeout(10);
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 500));
    await expect(runWithSignal(slow, timeoutSignal)).rejects.toBeDefined();
  });

  it('leaves no unhandled rejection behind when the signal had already fired', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const ac = new AbortController();
      ac.abort(new Error('cancelled'));
      let fail!: (err: Error) => void;
      const work = new Promise<string>((_resolve, reject) => { fail = reject; });
      await expect(runWithSignal(work, ac.signal)).rejects.toThrow('cancelled');
      fail(new Error('the abandoned work failed later'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('a call already cancelled when it arrives', () => {
  it.each([
    ['callGraph', callGraph],
    ['callGraphPerRequest', callGraphPerRequest],
  ] as const)('%s starts no Graph work', async (_name, call) => {
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    const work = vi.fn(async () => 'done');
    await expect(call({ signal: ac.signal }, work)).rejects.toThrow('cancelled');
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    ['callGraph', callGraph],
    ['callGraphPerRequest', callGraphPerRequest],
  ] as const)('%s does its work when not cancelled', async (_name, call) => {
    const work = vi.fn(async () => 'done');
    await expect(call({ signal: new AbortController().signal }, work)).resolves.toBe('done');
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('the reply to a call that timed out or was cancelled', () => {
  it.each([
    ['TimeoutError', 'Microsoft did not respond within the request timeout.'],
    ['AbortError', 'The request was cancelled.'],
  ])('%s says what happened, without sending the caller to sign in again', (name, error) => {
    const reply = buildErrorResponse(new DOMException('stopped', name));
    expect(reply.isError).toBe(true);
    const json = JSON.parse((reply.content[0] as { text: string }).text);
    expect(json).toMatchObject({ ok: false, error, next_step: 'list_files' });
    expect(json.action_required).toMatch(/check whether it went through/);
  });
});
