import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('internal reference strip', () => {
  it('passes the build checker for source and any compiled output', () => {
    const { error, signal, status } = spawnSync(process.execPath, ['scripts/check-internal-refs.mjs'], {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    expect(error, 'Could not launch the internal reference checker').toBeUndefined();
    expect(signal, 'The internal reference checker was terminated').toBeNull();
    expect(status, 'See the internal reference checker output above').toBe(0);
  });
});
