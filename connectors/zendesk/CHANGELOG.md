# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.4.3] - 2026-12-31

### Changed

- Check ticket ID and exact subject before one deletion request. Wrap external subjects and share renewal across processes.

### Added

- `delete_zendesk_ticket` moves one ticket to Deleted tickets after checking its ID and exact subject in the specified account. It sends at most one deletion request per call using the connection's existing Zendesk delete permission.

## [0.4.2] - 2026-12-09

### Changed

- Optional host-coordinated sign-in renewal, so connector processes share one renewal; safer refresh timeouts and retry guidance

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- For OAuth sign-ins, the connector retries the request with a fresh access token after Zendesk rejects the old one, with or without a coordinating host.
- Saved credentials always have owner-only read and write permissions.
- If a new or renewed sign-in cannot be saved, the connector reports the failure and explains what to do next.
- If disconnecting an account fails, the connector says the account may still be connected.
- Correcting sign-in settings retries a previously rejected renewal without restarting.
- Renewed sign-ins survive a failed save in memory, including when a coordinating host asks the connector to refresh itself. Rejected tokens are remembered, and other HTTP client errors no longer incorrectly ask for reconnection.
- With a coordinating host, timeouts, rate limits and service failures stay temporary even if the response says the sign-in was rejected. Coordinator replies are limited to 64 KiB and checked against the requested operation.
- If the connector already knows Zendesk refused an access token when it saves the renewed sign-in, it saves the token as expired so the sign-in can renew again. If renewal is temporarily unavailable, try again.

### Added

- OAuth sign-ins refresh as a public (PKCE) client: the refresh uses the token file's `client_id`, else `ZENDESK_CLIENT_ID`, and needs no client secret. Token files may carry optional `client_id` and `scope` fields; the stored scope is kept on refresh.
- `list_zendesk_accounts` reports `reconnect-required` for a sign-in that can't be renewed.

### Changed

- Token refresh requests are sent as JSON. `ZENDESK_CLIENT_SECRET` is sent only with an env-configured `ZENDESK_CLIENT_ID`, for confidential clients, and both env vars are read when a refresh happens rather than at startup. The hard-coded `read write` scope is no longer sent.
- A refused refresh token (`invalid_grant`, `invalid_client`, `unauthorized_client`) or a missing client id now returns `AUTH_FAILED` with "Reconnect Zendesk…"; a temporary failure (server error, rate limit, network) returns `AUTH_REFRESH_FAILED` "try again in a moment" once the access token has expired, before any API request.
- Account guidance in `list_zendesk_accounts` and the no-account error now points to signing in through the host app's Zendesk connector settings instead of the API-token tool.

### Fixed

- Concurrent tool calls share one refresh per subdomain, so a single-use refresh token is no longer spent twice; the token file is re-read first, so a token renewed by another process is used instead of spent again.
- The retry after an API 401 now uses the refreshed token even when the caller holds an account object loaded earlier.
- A failed proactive refresh is no longer ignored (which led to a 401 and a second refresh), and a refused refresh token is not sent again in the same process.
- `list_zendesk_accounts` no longer fails on an OAuth token file with a missing or out-of-range expiry.
- If a renewed token can't be saved, the connector keeps using it in memory instead of sending the already-spent refresh token again, and `list_zendesk_accounts` shows a `warning` on that account.
- A refresh that finishes after a new sign-in no longer overwrites it: the file is replaced only if it still holds the refresh token that refresh spent, and otherwise the new sign-in is used.

### Security

- Renewed tokens are written atomically (0600 temp file in the same folder, then rename), and a token file removed during a refresh (a disconnect) is not recreated. No refresh failure deletes or truncates a token file.
- Refresh failures log only the HTTP status and OAuth error code, never the response body or `error_description`; a corrupt token file's parse error is no longer logged, since it can quote file contents.
- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- The host app bridge is now reached only through the shared hardened reader: the bridge state file is refused if it is a symlink, not a regular file, too large, or holds an invalid port or token; the reply is checked against a schema, redirects are refused, and its error and warning text is wrapped as outside content.
- Removing an account now saves `accounts.json` atomically (owner-only temp file, then rename), so a failed save can't leave it half-written and an older file with wider permissions becomes owner-only (0600).
- `accounts.json` and token files are no longer read or written through a symlink: a symlinked file is refused and logged by error code only (a symlinked containing folder is fine). An unreadable `accounts.json`, or one containing invalid JSON, is now logged instead of ignored silently, and removing an account no longer overwrites it with an empty list; it is saved again once it reads cleanly.

## [0.4.1] - 2026-08-09

### Changed

- Close a live credential-deletion path traversal, vendor-field fail-closed, and Retry-After/error-text sanitization.

## [0.4.0] - 2026-08-06

### Changed

- Add Help Center search/get, view execution, user create-or-update, org get, CSAT; canonical null-safe envelopes; staging-dir exports; subdomain-validated credential deletion

### Security
- Migrated the untrusted-content envelope from the connector-local hand-rolled implementation to the canonical shared helper (`src/untrusted-content.ts`, vendored from the connector template per security invariant #6) and extended coverage: ticket subjects are now enveloped in every read path (previously only search results), and user names/emails, organization names, and macro titles are enveloped as well.
- Enveloped the remaining externally authored string fields in `<untrusted-content>` envelopes: macro action values, group names/descriptions, ticket-field titles/descriptions/custom options, view titles, organization domain names, user phone numbers, ticket tags and string custom-field values, Help Center `html_url`, and the `apply_zendesk_macro` preview payload.
- Widened the envelope close-tag breakout matcher to neutralise newline, carriage-return, and form-feed variants (`</untrusted-content\n>` etc.), not just space/tab.
- Export writes (`export_zendesk_tickets`, `get_zendesk_tickets_by_ids` with `save_to_file`) now enforce symlink-safe canonical containment under the system temp directory, open the target with exclusive create (never overwrite an existing file or follow a final-component symlink), and write through a single file descriptor. Both tools are now annotated `readOnlyHint: false, destructiveHint: true` since they can write local files.
- Stopped writing raw Zendesk error response bodies to stderr (they can contain echoed request data), and malformed success responses now fail closed with a sanitised `API_ERROR` instead of leaking runtime JSON parse fragments into model-visible errors. Unexpected internal errors return a generic `INTERNAL_ERROR` message; detail stays in local logs.
- User email inputs are validated for format and phone inputs for E.164, and all IDs/pagination parameters must be positive integers — invalid input now fails closed at the schema layer before any network call. Satisfaction date filters are validated before account resolution (which can trigger an OAuth refresh).
- The `apply_zendesk_macro` preview payload is now enveloped recursively: every string anywhere in the vendor-supplied preview ticket (tags, string custom-field values, nested free-text properties) is wrapped in an `<untrusted-content>` envelope, not just the top-level subject/description/comment body.
- Export writes now go to a fresh private per-export directory created atomically under the system temp directory (`mkdtemp`, mode 0700), carrying over only the requested file name; the actual path is returned as `file_path`. Because no validated pathname is ever opened, the parent-directory check-then-use (TOCTOU) race is closed by construction. A side effect: an export no longer fails when the requested path already exists — the pre-existing file is simply never touched.
- All remaining semantic input validation (required IDs/queries, export `output_path` containment, `include_comments`/`max_results` limits) now runs before account resolution, so invalid input is rejected without any network call — including an OAuth refresh. `ids` in `get_zendesk_tickets_by_ids` must also be non-empty at the schema layer.

### Fixed
- `list_zendesk_view_tickets` concise output now reports the page count against the view total and flags when more pages exist, instead of silently showing one page.
- `list_zendesk_ticket_comments` now surfaces author-name lookup failures in the output (and logs them) instead of silently falling back to raw user IDs.

### Added
- `list_zendesk_satisfaction_ratings` — list customer satisfaction (CSAT) ratings with score/date filters for support-quality reporting. Customer comments are enveloped as untrusted content.
- `create_or_update_zendesk_user` — create a user or update the existing one with the same email (`POST /api/v2/users/create_or_update.json`), enabling "add this new customer contact" flows. Marked `destructiveHint: true` per security invariant #7.
- `get_zendesk_organization` — fetch a single organization by ID for customer context.
- `search_zendesk_help_center_articles` and `get_zendesk_help_center_article` — search and read Zendesk Help Center (Guide) articles so support replies can be grounded in the company's own knowledge base. Titles, snippets, and bodies are enveloped as untrusted content.
- `list_zendesk_view_tickets` — execute a Zendesk view and list its tickets (`GET /api/v2/views/{id}/tickets.json`), closing the gap where `list_zendesk_views` advertised finding tickets by view but no tool could run one.

### Changed
- Reworked `README.md` to explain when to choose this local Zendesk connector, what support workflows it helps with, and how it handles customer-authored ticket content.

## [0.3.2] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.
- **registry**: cohort review fixes + Office REBEL_OFFICE_* → MCP_OFFICE_* rename + browser-automation mcpName.

### Fixed
- **zendesk**: wrap returned ticket bodies in untrusted-content envelopes (M3.5b)
- **zendesk**: neutralise untrusted-content close-tag breakout (M3-fix-B)
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.3.1] - 2026-04-29

### Fixed
- **zendesk**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.3.1. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.3.0] - 2026-04-11

### Added
- **zendesk**: npm publish pipeline — package rename, FSL-1.1-MIT licence, mock test harness, CI. Preparing @mindstone/mcp-server-zendesk for first npm publish.
- **ci**: Add catalog-entry.json manifest and generalise publish workflow. Enables automated catalog sync to MindstoneRebel via repository_dispatch after npm publish.
- **zendesk**: migrate test helpers to shared test-harness

### Fixed
- **ci**: remove --provenance from publish (requires public repo). Bump to rc.2 for retry.
- **ci**: harden publish pipeline — branch guard, triple version sync, Node >=20.
- **zendesk**: migrate remaining local helper imports to shared test-harness
- **bridge**: clean brand references from template and batch1 connectors
- **zendesk**: add bridge env var comment to bridge.ts for scan compatibility

## [0.2.0] - 2026-04-07

### Added
- initial Zendesk connector spike
- **zendesk**: OSS hardening — security fixes, README rewrite, build cleanup.
- **zendesk**: SDK upgrade to McpServer + Zod + ESM npx distribution

### Changed
- Remove all Mindstone/Rebel-specific references from connector source.

### Fixed
- Address review findings — fix gitCommit cwd, NODE_PATH, and remaining Rebel naming.
- Use generic MCP_HOST_BRIDGE_STATE in wiring example for consistency
- Replace misleading standalone env vars with actual accounts.json setup instructions.
