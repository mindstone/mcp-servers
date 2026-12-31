# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.4.3] - 2026-12-30

### Changed

- Delete a Salesforce record after checking its ID and exact name. Each verified attempt sends at most one deletion request.

### Added

- `salesforce_delete_record` checks the record ID and exact `current_name` against Salesforce before each deletion attempt. It preserves spelling and spacing, requires visible text, and refuses control characters, invalid Unicode, line or paragraph separators, and directional embeddings, overrides or isolates. Mismatches and records without a readable `Name` stop the deletion. Cancellation received before dispatch stops the deletion, including after session renewal. If the outcome is uncertain, look up the ID in the same Salesforce account.

## [0.4.2] - 2026-12-16

### Changed

- Queries page through results in Salesforce's own batches instead of stopping at 200 records, and a reply too large for one message comes back in smaller batches or as a plain error.

### Changed

- `salesforce_query` no longer adds or lowers a LIMIT to 200. Salesforce's own batch of up to 2,000 records bounds each response; when more are left the result carries `done: false` and `nextRecordsUrl`, and passing that back as the new `next_records_url` input returns the next batch. Only the query locator is used, so the request always goes to the connected org. Two limits Salesforce sets itself are still applied: `FIELDS(ALL)` and `FIELDS(CUSTOM)` queries get a LIMIT of at most 200, and a `GROUP BY` query with no LIMIT gets LIMIT 2000, since Salesforce cannot page grouped results.
- The object tools and `salesforce_get_records` accept a `limit` up to 2,000 (was 200), and return `done` and `nextRecordsUrl` when Salesforce has more records.
- `salesforce_search` accepts a `limit` up to 2,000 (was 200), the most SOSL returns.
- A reply must fit in one MCP message (10 MB). When a batch of wide records would not, the query is asked again for a smaller batch, down to 200 records, and the rest stay reachable through `nextRecordsUrl`. A query Salesforce cannot page (one with `OFFSET` or `GROUP BY`) is not cut short this way. A reply that still does not fit, or any other reply that large, error replies and the MCP SDK's own argument errors included, returns a `REPLY_TOO_LARGE` error saying to ask for fewer fields or records, instead of being lost on the way.

## [0.4.1] - 2026-12-09

### Changed

- Optional host-coordinated sign-in renewal, so connector processes share one renewal; safer refresh timeouts and retry guidance

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- For OAuth sign-ins that can be renewed, the connector retries the request with a fresh access token after Salesforce rejects the old one, with or without a coordinating host.
- Standalone sign-in checks that the browser reply belongs to the current sign-in attempt and stops the token exchange when sign-in times out.
- Saved sign-ins carry a format version. Older files still work, and a file from a newer connector is preserved with a message to update.
- Sign-in client errors ask for reconnection, while temporary renewal failures ask to retry, with or without a coordinating host.
- After a temporary renewal failure, later calls pick up a newer saved sign-in with a different refresh token.
- A slow refresh no longer replaces a newer sign-in with a different refresh token, and rejected refresh tokens are remembered. Invalid renewal URLs and failing refresh listeners return an error instead of leaving calls waiting.
- Browser sign-in pages prevent caching and referrer sharing; saved sign-ins explicitly retain owner-only permissions.
- With a coordinating host, timeouts, rate limits and service failures stay temporary even if the response says the sign-in was rejected. Coordinator replies are limited to 64 KiB and checked against the requested operation.
- If the service has already refused the access token when the connector saves a renewed sign-in, it saves the token as expired so the sign-in can renew again. If renewal is temporarily unavailable, try again.

## [0.4.0] - 2026-12-02

### Changed

- Stage order and picklist values for opportunities; websocket-driver 0.8.3 and zod 4.6.7 security fixes

### Added

- `salesforce_get_opportunities` returns the org's own stage order (`stageOrder`: each active stage's API value with closed and won flags), and, when the org has opportunity record types, each record's `RecordTypeId` and that record type's stages in order (`stageOrderByRecordType`). If the order cannot be read, the deals still come back with `stageOrder: null` and `stageOrderUnavailable` saying so; an expired sign-in still fails the call, as for any other read.
- `salesforce_describe_object` returns `picklistValues` (active values, API value and label, in the org's order) for picklist and multipicklist fields.

### Changed

- The `salesforce_update_opportunity` description tells the assistant to take "next" or "previous" stage from that order, never from stage names, and to ask when the order is missing or the next stage would close the deal without a clear won or lost.

### Security

- websocket-driver moves from 0.7.5 to 0.8.3 (GHSA-v36f-rjg3-3v46 and eight other advisories), and zod from 3.25.76 to 4.6.7 (GHSA-mrhx-c7xc-m3w5). Dev-only tooling moves to fixed releases too, so `npm audit` reports no High or Critical. Tool input schemas are unchanged, except that free-form `fields` objects now say their keys are strings.

## [0.3.0] - 2026-11-22

### Changed

- Hardened host-bridge and saved sign-in reads, safer sign-in writes, SOQL quoting repair, Salesforce API v67.0.

### Fixed

- `salesforce_query` now accepts two SQL quoting habits that Salesforce refuses: a doubled apostrophe inside a string (`'O''Brien'`) is sent as `'O\'Brien'`, and a double-quoted string (`"Acme"`) is sent single-quoted. Valid SOQL is sent unchanged.

### Changed

- Calls Salesforce API v67.0 (Summer '26) instead of v66.0, staying one release behind the current one.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- The connection to the host app now goes through the shared hardened reader: its state file must be a plain file of the expected shape, a redirect is never followed, and its reply is checked before use.
- Saved sign-in files are read more carefully: a symbolic link, a file that is not a regular file, a file over 64 KiB, malformed JSON, or a sign-in whose Salesforce addresses are not https is refused, with a short note in the log that never includes the file's content.
- Saving a sign-in creates its temporary file fresh every time, so a file or link already at that name is never written through.

## [0.2.6] - 2026-11-06

### Changed

- When Salesforce refuses a field, the error also offers up to three real field names from that object as possible matches.

### Added

- When Salesforce refuses a field, the error also offers up to three real field names from that object as possible matches. The original error is unchanged.

## [0.2.5] - 2026-11-02

### Changed

- Ask to reconnect when Salesforce refuses the saved sign-in, retry a failed sign-in save, keep vendor error codes, send date and null filters unquoted. No live-org QA.

### Fixed

- Ask to reconnect when Salesforce refuses an expired or revoked refresh token, and reload the saved sign-in on the next call.
- Preserve validation and vendor error codes when their messages contain the token-save failure phrase.
- Retry a failed save of a renewed sign-in before the next request, without blocking the request if saving still fails.
- Send date, datetime and JSON null filter values unquoted in `salesforce_get_records`.
- Explain in the tool description that `LIKE` matches literally, ignoring case, and `%` and `_` are not wildcards.
- Correction to 0.2.4: a failed save of a renewed sign-in is reported as `TOKEN_SAVE_FAILED` and the request does not run; it was not only logged.

## [0.2.4] - 2026-11-01

### Changed

- Fix raw aggregate queries, apostrophe escaping, get_notes and failed sign-in saves; keep rotated refresh tokens. No live-org QA.

### Fixed

- Keep ungrouped aggregate queries valid: omit generated LIMIT clauses, preserve a caller's COUNT() limit, and remove limits Salesforce rejects on other aggregates. Keep FOR VIEW and FOR REFERENCE after LIMIT and OFFSET.
- Escape SOQL and SOSL apostrophes with backslashes. `%` and `_` are escaped only in LIKE.
- Accept relationship field paths such as Owner.Name in reads and filters while rejecting malformed paths and dotted write keys.
- Recognize expired sessions from Salesforce's error code, including while attaching a note, and add recovery hints for invalid fields, invalid objects and malformed queries.
- Read linked notes with two queries instead of an unsupported ContentDocumentLink semi-join. Skip the second query when no links exist and report truncation when the 150-link lookup cap is reached.

- Report a failed save of a renewed sign-in as `TOKEN_SAVE_FAILED` instead of carrying on silently. The request does not run, and a retry works.
- Keep a rotated refresh token. With refresh-token rotation turned on for the org, each refresh returns a new refresh token and retires the old one; the connector kept presenting and saving the old one, so the next refresh failed and the user had to reconnect. The refresh handler now takes up the new token in the live connection and in the saved token file, and a failed save is logged rather than left as an unhandled rejection.

## [0.2.3] - 2026-09-29

### Changed

- Accept the argument names models send (query, soql, object, sobject, record_id, account_id, status, max_results) and strip a trailing ';' from raw SOQL.

### Added

- Accept the argument spellings callers actually reach for, alongside the canonical ones: `query` for `salesforce_search`'s `search_term`, `soql` for `salesforce_query`'s `query`, `account_id`/`status` for `salesforce_get_opportunities`, `query`/`max_results` for `salesforce_get_accounts`, `object` for `salesforce_describe_object`, `sobject`/`record_id` for `salesforce_get_records`, and `record_id` for `salesforce_update_record`. The advertised schema is strict, so these were previously rejected before the handler ran. The canonical spelling wins when both are supplied (an empty string counts as not supplied); supplying neither now returns a `MISSING_ARGUMENT` error naming every accepted name. `salesforce_get_records` also accepts `fields` as a comma-separated string, and `salesforce_search` accepts (and ignores) `returnJson` — output is always JSON.

### Fixed

- Strip a pasted trailing `;` from a `salesforce_query` SOQL statement before applying the 200-record cap. SOQL has no statement terminator, so the query previously reached Salesforce as a syntax error. A `;` inside a string literal is left alone.

## [0.2.2] - 2026-08-18

### Changed

- Wait out the interactive OAuth flow on the bridge configure call (5-min budget) instead of aborting at 30s with a spurious authentication failure

## [0.2.1] - 2026-08-09

### Changed

- Envelope auth-tool external fields before they reach the model; ref-token disconnect round-trip hardening.

### Fixed

- Envelope auth-tool external text (`username`, bridge/OAuth `error`, and the stored `username` / `instance_url` / `connected_at` in `salesforce_list_connected_accounts`) in `<untrusted-content>` tags before it reaches model-visible output, closing the residual raw channel from the 0.2.0 security review (addendum C). The account list now exposes a connector-authored account `ref` (hash of the storage id, which stays internal) that `salesforce_disconnect_account` accepts in place of the username.

## [0.2.0] - 2026-08-07

### Changed

- Salesforce connector: canonical result envelopes, untrusted-content fencing, API pinned v66.0; expanded record/query actions.

### Added

- New Case tools: `salesforce_get_cases`, `salesforce_create_case`, `salesforce_update_case` for support/customer-success workflows.
- New Event tools: `salesforce_get_events`, `salesforce_create_event` for calendar/meeting-prep workflows. Date filters accept plain dates or ISO 8601 datetimes.
- New `salesforce_search` tool: cross-object full-text search (SOSL) across Account, Contact, Lead, Opportunity, Case, Task, and Event. Search terms are escaped against SOSL reserved characters.
- New Note tools: `salesforce_get_notes` and `salesforce_create_note` (ContentNote, linked to a record via ContentDocumentLink) for meeting-notes-into-CRM workflows. Note bodies are base64-decoded and enveloped on read.
- New Campaign read tools: `salesforce_get_campaigns` and `salesforce_get_campaign_members` for marketing attribution questions.
- New `salesforce_run_report` tool: run an existing Salesforce report via the Analytics REST API and return groupings, aggregates, and (optionally) detail rows.

### Changed

- The Salesforce API version is now pinned to v66.0 (Spring '26) via `SALESFORCE_API_VERSION` instead of riding jsforce's bundled default (v50.0), so the connector talks to a deliberate, tested API version.
- All record-creation and lead-conversion tools now carry `destructiveHint: true` so hosts can gate them behind explicit approval.
- `salesforce_search` returns a `truncated` flag: the tool probes with one extra record so a clipped result is distinguishable from a complete one (SOSL exposes no total count).
- `salesforce_create_note` no longer leaves an orphaned note behind when attaching to the parent record fails — it rolls the note back, and if the rollback itself fails the error reports the orphaned note ID for manual cleanup.

### Fixed

- Record sanitization no longer passes whole `attributes` objects or arbitrary `*Id`-keyed strings through raw: `attributes` values are sanitized recursively, and only values actually shaped like a Salesforce ID (15/18-character alphanumeric) stay raw for copy-paste into follow-up calls.
- `salesforce_convert_lead` now checks the record-level `success` flag in the SOAP conversion result instead of reporting success unconditionally — a validation rule blocking the conversion now surfaces as a `CONVERT_ERROR` failure rather than a conversion that never happened.

### Security

- Envelope every record field returned by `salesforce_query`, `salesforce_get_records`, and all `salesforce_get_*` tools in `<untrusted-content>` tags so org-authored text (names, emails, descriptions, subjects) is treated as data, not instructions (FOX-3490). Record IDs stay raw so they can be reused in follow-up calls. Org-authored labels in `salesforce_describe_object` and `salesforce_list_objects` are enveloped too.
- `salesforce_convert_lead` output now gets the same treatment: the conversion result is sanitized (record IDs stay raw), and org-authored conversion error messages (validation-rule text returned in the SOAP result) are enveloped instead of returned raw.
- Vendor-authored error output (Salesforce validation-rule messages and API error bodies surfaced by jsforce) is now enveloped in `<untrusted-content>` instead of returned raw, and unexpected runtime errors return a generic `INTERNAL_ERROR` message — the raw detail goes to local logs only, so response-body fragments and environment details (e.g. tokens embedded in ad-hoc error text) cannot reach model-visible output.

## [0.1.3] - 2026-06-12

### Changed

- Bridge mode: attach the jsforce refresh token only when OAuth2 client info is present so the connection no longer throws at construction; degrade to SESSION_EXPIRED on token expiry.

### Fixed
- **salesforce**: bridge-mode tool calls no longer fail with `Refresh token is specified without oauth2 client information or refresh function`. The connector only hands jsforce a refresh token when it also has the OAuth2 client info to use it; in bridge mode (host owns OAuth, no `SALESFORCE_CLIENT_ID`/`SALESFORCE_CLIENT_SECRET` in the connector env) it now operates on the access token and surfaces a reconnect prompt on expiry instead of throwing on every call.

### Changed
- Reworked `README.md` to explain when to choose this local Salesforce connector, what sales workflows it helps with, and the main setup and safety notes.

## [0.1.2] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.
- **registry**: cohort review fixes + Office REBEL_OFFICE_* → MCP_OFFICE_* rename + browser-automation mcpName.

### Fixed
- **salesforce**: salesforce_update_contact targets Contact, not Account (M2.7)
- **salesforce**: replace [Connector Name] placeholder in LICENSE with Salesforce MCP Server (M2.8)
- **salesforce**: harden SOQL escaping and OAuth bind (M3.2)
- **salesforce**: make SOQL comment-stripping quote-aware (M3-fix-A)
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.1.1] - 2026-04-29

### Fixed
- **salesforce**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.1.1. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.1.0] - 2026-04-29

### Added
- **salesforce**: Port Salesforce MCP connector to OSS npm package.
