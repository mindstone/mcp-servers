import { expect, it } from 'vitest';
import { prepareOutgoing } from '../src/inline-images.js';

// A received email can end up in a draft body, so its HTML must not be able to stall the connector.
// This took several seconds before the fix and takes a few milliseconds after it.
const LIMIT_MS = 1_000;

function elapsed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

it('scans a long unclosed tag name in linear time', () => {
  const body = `<${'a'.repeat(80_000)}`;
  expect(elapsed(() => prepareOutgoing(body, {}, 0))).toBeLessThan(LIMIT_MS);
});

it('reads a quote directly after a tag name as part of that tag', () => {
  const body = `<a"<img src='cid:missing'>">text</a>`;
  expect(prepareOutgoing(body, {}, 0).body).toBe(body);
});
