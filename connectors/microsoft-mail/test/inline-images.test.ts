import { expect, it } from 'vitest';
import { prepareOutgoing, unreferencedImageIds } from '../src/inline-images.js';

// A received email can end up in a draft body, so its HTML must not be able to stall the connector.
// Each case took several seconds before the fix and takes a few milliseconds after it.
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

it('searches the new body once for a picture the old body repeats', () => {
  const oldBody = '<img src="cid:ab1">'.repeat(20_000);
  let removed: Set<string> | undefined;
  expect(elapsed(() => {
    removed = unreferencedImageIds(oldBody, 'ab'.repeat(50_000), new Set(['ab1']));
  })).toBeLessThan(LIMIT_MS);
  expect(removed).toEqual(new Set(['ab1']));
});

it('reads a quote directly after a tag name as part of that tag', () => {
  const body = `<a"<img src='cid:missing'>">text</a>`;
  expect(prepareOutgoing(body, {}, 0).body).toBe(body);
});

it.each([
  { when: 'two files differ only by URL escapes', old: 'a%2Eb', next: '', files: ['a%2Eb', 'a.b'], removed: ['a%2Eb'] },
  { when: 'only the escaped spelling matches a file', old: 'a%2Eb', next: '', files: ['a.b', 'other'], removed: ['a.b'] },
  { when: 'the new body escapes the same ID', old: 'a.b', next: '<img src="cid:a%2Eb">', files: ['a.b'], removed: [] },
  { when: 'the URL escape is broken', old: '50%zz', next: '', files: ['50%zz'], removed: ['50%zz'] },
  { when: 'the ID has no letters or digits to compare', old: '._-', next: '', files: ['._-'], removed: [] },
  { when: 'the old body never showed the file', old: 'other', next: '', files: ['a.b'], removed: [] },
])('picks the pictures to remove when $when', ({ old, next, files, removed }) => {
  expect(unreferencedImageIds(`<img src="cid:${old}">`, next, new Set(files))).toEqual(new Set(removed));
});
