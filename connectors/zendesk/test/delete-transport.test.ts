import { execFileSync } from 'node:child_process';
import { it } from 'vitest';

// Run npm run build first. The child loads dist/server.js outside the MSW
// setup so Node's own Fetch handles the 421.
it('sends one empty DELETE per verified ticket through Node Fetch', () => {
  execFileSync(process.execPath, ['test/helpers/delete-transport.mjs'], {
    env: {},
    timeout: 10_000,
  });
});
