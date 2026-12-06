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

Hosts opt in with `MCP_RENEWAL_COORDINATOR_STATE`. Coordinator replies are capped
at 64 KiB, and returned permits and publications must match the request's operation
id. A failed save keeps the successful rotation for retry and still publishes its
outcome. Local refreshes retain unsaved rotations and remember rejected tokens.
Tests in `test/contract.ts` and `test/security.ts` run through the connectors
that import them. For example, from the mcp-servers folder:

```sh
cd connectors/quickbooks
npm test
```

Do not run `npm test` in this folder: without a package manifest, npm walks up
to the host repository and starts its entire test suite.
