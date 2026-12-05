# Connector renewal client source

This source is copied into independently released connectors. It is not an npm
package and must never be published. Keeping it without a package manifest also
keeps it out of the shared-package release and version checks.

After changing `src/client.ts`, run from `mcp-servers`:

```sh
node scripts/sync-shared-sources.mjs
node scripts/sync-shared-sources.mjs --check
```

Each adopting connector's `test/renewal-client-parity.test.ts` checks its copy.
The contract tests use the shared fake bridge in `test/fake-bridge.ts`.
Google, Microsoft and Slack still use their existing clients.
