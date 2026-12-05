import fs from 'node:fs';
import { expect, it } from 'vitest';
import { CANONICAL } from '../../../scripts/sync-shared-sources.mjs';

it('ships the generated canonical renewal client unchanged', () => {
  expect(fs.readFileSync(new URL('../src/vendor/renewalCoordinatorClient.ts', import.meta.url), 'utf8')).toBe(CANONICAL['renewalCoordinatorClient.ts']);
});
