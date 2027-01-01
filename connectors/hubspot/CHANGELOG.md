# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.8.1] - 2027-01-01

### Changed

- Name the message a conversation reply can answer, so a reply pinned to an earlier reply, note or status change can be corrected.

### Fixed

- When a reply points at an earlier reply, note or status change, say to use the customer's incoming email instead of reporting an unexpected HubSpot response. Nothing is sent.

## [0.8.0] - 2026-12-30

### Changed

- Support Inbox replies, private notes, conversation actions, CRM history and eligible marketing drafts and list campaigns; denied Help Desk replies return unsent text and ticket link.

### Added

- Browse support conversations, reply by email, leave internal notes and manage thread status and assignment.
- Discover custom schemas, update and archive CRM records, and request property history with record reads.
- Create, edit or delete unsent marketing email drafts. A separate publish tool checks the reviewed draft and explicit list destinations before requesting bulk delivery.

### Changed

- Explain when an older grant needs a single reconnect for optional access, including logged email bodies.
- When HubSpot rejects a conversation reply with HTTP 403, return its original subject and text as an unsent draft and include a ticket link when verified. The connector makes one send attempt. Sending from paid Help Desk remains unverified.

## [0.7.0] - 2026-12-26

### Changed

- A second HubSpot account under the same sign-in email works: new deals still get their owner, and the account list shows each account's name.

### Added

- A second HubSpot account under the same sign-in email works, stored as `<email>#<hub_id>`: new deals still get their owner, and `list_hubspot_accounts` shows each account's `accountName` when it has one.

### Fixed

- The account tools no longer say to pass an email address to other tools: each connection works only with the account it was set up for, and removal needs that account's `email` value exactly as listed.

## [0.6.0] - 2026-12-24

### Changed

- Searches say whether their answer is complete. Behaviour change: a limit of 0, a negative or fractional limit, or a malformed filter now gives an error that says what to send instead.

### Added

- Record searches state, in tool metadata (`answers/complete`), where their rows are and how to read them to the last page, so a host can tell a complete answer from a partial one. Each answer carries `propertiesComplete`: `false` when a requested property is unknown or could not be checked, or when requested email bodies are or may be redacted.
- `search_hubspot_tasks` and `search_hubspot_line_items` list the `query` argument they already accepted.

### Fixed

- Record searches refuse an argument they do not know or cannot use, name it and say what to send instead. Before, an unknown one was dropped and a wider list came back. A `null` argument, an empty `query` or an empty `after` (the first page) counts as not given, if the host passes it on. If you send fixed arguments, check for these:

  | Before 0.6.0 | Send instead |
  |---|---|
  | `filterGroups` was ignored | `filters`, all of which must match; one search for each either-or group |
  | `filters` given as one object was ignored | a list, also for one filter |
  | `sorts` and `sort` were ignored | leave out, read every page with `after`, then sort |
  | `offset`, `page` and `cursor` were ignored | `after`, with the text in `paging.next.after` |
  | `pageSize` and `fields` were ignored | `limit`, at most 200, and `properties` |
  | `email` or another account argument was ignored | leave out if it named the account, as the connected one is searched; `filters` on `email` to find records by address |
  | `query` was ignored by the call, meeting and email searches | `filters`, or `search_hubspot_object` with a `query` |
  | `limit: 0` meant 10 | a whole number, 1 to 200, or leave out for 10 |
  | any other unknown argument, such as `status`, was ignored | `filters`, if it is a property the records must match; otherwise leave out |

- The published input of every record search says what the search accepts: the parts of a filter, lists and ranges of values, and at most 10,000 entries in a list (HubSpot itself takes far fewer, as a whole search may have 3,000 characters). A list is checked up to its first bad entry, so a very long invalid one no longer fills the memory.
- `search_hubspot_calls`, `search_hubspot_meetings` and `search_hubspot_emails` refuse a text `query`, which these three tools cannot search by, and say what to use instead. Before, the query was ignored and an unfiltered list came back.
- Searches for calls, meetings and emails warn about unknown property names, as the other record searches do.
- `search_hubspot_object` says when the email bodies it returns are or may be redacted, as `search_hubspot_emails` does.
- After this connector creates or archives a property, its next search checks names against a fresh list. Before, that could take five minutes, as it still can for a change made elsewhere, such as in HubSpot itself.
- When HubSpot rejects a value while a record is created or updated, the error lists only property names. Before, other text in HubSpot's answer, such as the rejected value, could be passed on as a name.
- A refused search quotes an unknown argument whose name is not a plain word, with hidden characters escaped.

## [0.5.2] - 2026-12-09

### Changed

- Optional host-coordinated sign-in renewal, so connector processes share one renewal; safer refresh timeouts and retry guidance

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- After HubSpot rejects an access token, the next call requests a fresh one when renewal is enabled, with or without a coordinating host.
- A failed save keeps the renewed sign-in for retry, and a refused refresh token is not sent again. A new sign-in with a different refresh token takes precedence over a stale refresh.
- With a coordinating host, timeouts, rate limits and service failures stay temporary even if the response says the sign-in was rejected. Coordinator replies are limited to 64 KiB and checked against the requested operation.
- If the service has already refused the access token when the connector saves a renewed sign-in, it saves the token as expired so the sign-in can renew again. If renewal is temporarily unavailable, try again.

## [0.5.1] - 2026-12-03

### Changed

- Delete and other write tools no longer ask for a separate confirm; Rebel's own permission card decides. Also accepts every association label category and redacts tokens from error replies.

### Changed

- Tool descriptions no longer tell the assistant to ask before deleting notes or workflows; the tools stay marked destructive so the host decides. Workflow deletion no longer needs a confirm argument. A call that still passes `confirm` keeps working: it is ignored.

### Fixed

- Every successful HubSpot reply, including file uploads and token introspection, is now checked against the shape the tool expects. A reply that is not JSON or is missing a field the tool relies on fails with `INVALID_RESPONSE` instead of passing a half-read value on. Only operations that return nothing, and workflow enrollment, accept an empty (204) reply. A knowledge-base reply missing the queried fields is now `INVALID_RESPONSE` rather than an empty article list.
- File uploads now use the same `HUBSPOT_REQUEST_TIMEOUT_MS` deadline as every other request, so a stalled upload fails with `REQUEST_TIMEOUT` instead of hanging.
- Lookups that degrade instead of failing (a file's signed URL, a contact's engagement timeline, the sales-email scope check) now keep the error code, in the log and, where the tool reports the gap, in its result.

### Security

- A failed HubSpot reply that echoes the access token no longer keeps it in the thrown error's details or message.
- Knowledge-base diagnostics no longer log the key names of HubSpot's reply.

## [0.5.0] - 2026-11-16

### Changed

- Declare file operands (files/readInputs, files/readModes) so Rebel can hand the connector files outside the workspace, e.g. in linked Spaces.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.

### Changed

- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

### Security

- Keep every ID placed in a request path inside its own path segment (owners, pipelines, forms, marketing emails, lists, files, analytics reports), and refuse `.` and `..`, so a crafted ID cannot redirect a read or delete to another record. The `properties` list on call, email and meeting lookups is now encoded, so it cannot add other query parameters. Knowledge-base GraphQL queries now write the article ID as a proper string literal and accept only whole-number `limit` and `offset`.

## [0.4.1] - 2026-08-08

### Changed

- Derive scope tier solely from the OAuth grant: the HUBSPOT_SCOPE_TIER env override is removed; the stored grant is the sole authority.

### Removed

- **hubspot**: `HUBSPOT_SCOPE_TIER` env override removed. The scope tier is a user-controllable property of the OAuth grant, so the non-user-controllable env-var gate is gone; the tier now derives solely from the connected account's stored `scopeTier` (falling back to `full`, and failing closed to `readonly` when `accounts.json` is unreadable).

## [0.4.0] - 2026-08-05

### Changed

- Add custom objects, list membership writes, notes lifecycle, email engagement reads; deny-by-default envelopes; API prefix registry; three hardening rounds

### Added

- 1:1 sales email engagement reads: `search_hubspot_emails` and `get_hubspot_email` expose logged email engagements (subjects, senders, direction, timestamps). HubSpot silently redacts email bodies unless the connected app holds the `sales-email-read` scope, so the tools introspect the token and attach a model-visible `notes` warning when the scope is definitively absent — and an explicit "could not verify" warning when introspection fails or reports no scopes — no silent degradation in either direction. The check is memoised per access token, so a reconnect or token rotation always re-runs it. `get_contact_engagements` carries the same warning.
- List membership write tools: `add_hubspot_list_members` and `remove_hubspot_list_members` (up to 100 record IDs per call, validated against the connector's ID shape; both flagged `destructiveHint`). Membership writes only work on MANUAL and SNAPSHOT lists — HubSpot rejects them on DYNAMIC lists — and require the `crm.lists.write` OAuth scope; the tool descriptions say both, and a scope-less tenant gets the honest multi-cause 403 copy.
- Generic custom-object tools: `search_hubspot_object`, `get_hubspot_object`, and `create_hubspot_object` work with any CRM object type (standard plural names or tenant-defined custom objects such as `p_widgets` / `2-1234567`). Text search uses HubSpot's native full-text `query` field; `objectType` is validated against the connector's safe-shape regex before any path interpolation. Custom object types need the `crm.objects.custom.read` / `crm.objects.custom.write` OAuth scopes enabled on the connected app — a 403 surfaces the honest multi-cause capability copy.
- Notes read/update/delete tools: `search_hubspot_notes` (text search matches `hs_note_body`), `get_hubspot_note`, `update_hubspot_note`, and `delete_hubspot_note`. Notes were previously create-only, which dead-ended meeting-note workflows; the full lifecycle is now available. Update/delete are flagged `destructiveHint` per the write-tool convention.

### Changed

- Centralised every HubSpot API path prefix in `HUBSPOT_API_PREFIXES` (`src/api/hubspot-client.ts`). HubSpot is moving from numeric API versions (`/crm/v3/...`) to date-based versions (`/crm/objects/2026-03/...`) with the version segment in a different position per layout, so each product family's prefix is now a single constant — migrating a family later is a one-line edit instead of a sweep across every call site. No behavioural change; the existing mock-API tests assert the exact request paths.

### Security

- Wrapped all external, attacker-controllable text returned by HubSpot in `<untrusted-content source="hubspot:…">` envelopes with close-tag breakout escaping (FOX-3490 remediation): CRM record property values, note and engagement bodies, conversation thread messages and original content, knowledge-base article content, form submissions, marketing email subjects, list/workflow/property names and labels, and file metadata. Record IDs, enums, URLs, timestamps, and pagination cursors stay literal so tool round-trips (get-by-ID, pagination, schema-driven writes) keep working. Implemented as a deny-by-default walker (`src/sanitize.ts`) over the vendored envelope helper (`src/untrusted-content.ts`): every string is enveloped unless its key is a recognised structural identifier, so prose fields HubSpot adds in the future are safe by default.
- Hardened the envelope walker after adversarial review: every value inside a record's `properties` bag is now enveloped regardless of property name (custom property names are tenant-defined, so a free-text property named `status`/`type`/`email` could previously bypass the envelope; record IDs still round-trip via the top-level `id`). Per-surface exceptions are path-scoped rules pinned to the documented response shapes instead of key-name sets applied at every nesting level, object keys are defanged against close-tag breakouts, and the walk fails closed beyond a depth/node budget.
- Validated `objectId` (and the engagement IDs) before path interpolation on the generic CRM object tools, and paired every generic CRUD path segment with `encodeURIComponent` — a crafted ID carrying `../` or `?`/`#` could previously reroute an authenticated request to another HubSpot API path.
- Redacted the OAuth access token from request debug logs and structured error summaries. HubSpot's token-info endpoint is addressed by the token itself, and the sales-email scope check made that path reachable from a tool call.
- Enveloped engagement bodies returned by `get_contact_engagements`, which fetched them through the raw client without sanitization.
- The envelope walker's per-surface literal rules now match exact documented object paths (root and `results`-nested shapes are enumerated explicitly) instead of suffix-matching — an attacker-controlled parent could previously recreate a trusted suffix (e.g. `audit.options[].value`) and inherit the exception, exposing free text raw.
- The sales-email-read scope check's in-flight introspection is now keyed per access token like the memoised verdict — a concurrent token rotation/reconnect could previously await another token's check and cache its verdict under the wrong token, suppressing (or forging) the redaction warning.

### Fixed

- The sales-email-read scope check no longer degrades silently: an introspection failure or a scope-less introspection response attaches an explicit "could not verify" `notes` warning, and the memoised answer is keyed by the access token instead of cached process-globally (a reconnect/token rotation previously could have reused a stale verdict for the wrong credential).
- `getHubSpotClientAsync` reuses the cached client only when the access token (not just the account email) is unchanged — a same-account token file replacement previously kept serving the stale token.
- `get_contact_engagements` now reports partial failures in model-visible `notes` — a failed association lookup names the engagement types missing from the timeline, and omitted per-engagement fetches are counted. Previously the gaps were only logged, so an incomplete timeline could look complete.
- `add_hubspot_list_members` / `remove_hubspot_list_members` reject an empty `recordIds` array before any API call (`minItems: 1` in the schema plus a runtime guard) — an empty write was previously a silent no-op the model would report as success.

## [0.3.1] - 2026-07-30

### Changed

- Honest multi-cause 403 copy connector-wide with sanitised requiredScopes diagnostics; some 403 error codes normalised (e.g. PERMISSION_DENIED to SCOPE_MISSING)

### Changed

- Extended the honest 403 capability-denied copy across the whole connector — marketing emails, marketing analytics, workflows/automation, the knowledge base, record associations, contacts batch-read, and any generic marketing 403 (previously single-cause "requires Marketing Hub" / "reconnect to refresh scopes" messages that sent users in circles). The message now names all three reasons a capability can be unavailable — the account's plan doesn't include it, the signed-in HubSpot user lacks permission, or (less commonly, since an unauthorised optional scope usually fails the OAuth connect loudly) the app isn't authorised for it — leading with the likelier causes and presenting reconnecting only as the final step once the underlying cause is resolved. Two paths keep a legitimate reconnect-first hybrid because the scope was genuinely added to the app at a known date, so accounts connected earlier really do need to reconnect: HubSpot Lists (`crm.lists.read`) and the conversations tools (`conversations.read`).
- Aligned the model-visible tool descriptions with the same multi-cause wording so the tool contract no longer primes reconnect-first behaviour on a 403: the workflow tools (`list_hubspot_workflows`, `get_hubspot_workflow`, `enrol_in_hubspot_workflow`), the knowledge-base tools (`list_hubspot_kb_articles`, `get_hubspot_kb_article`), and the conversations tools.

### Fixed

- Scope-denied 403s now capture the scope(s) HubSpot names in the error body (`requiredScopes`) into structured error details, so a missing-scope problem is diagnosable from logs instead of guessed. Never fabricates a scope when HubSpot names none. This now covers the association and knowledge-base API-error paths in addition to CRM/files/marketing/workflows.
- Knowledge-base GraphQL failures (which return HTTP 200 with an `errors` array) now classify the cause internally — a missing Service Hub tier versus a missing scope — instead of matching on error-message substrings, so the tier-vs-scope distinction is robust and the scope case gets the honest multi-cause copy rather than reconnect-first advice.

## [0.3.0] - 2026-06-29

### Changed

- Warn on unknown CRM property names with did-you-mean instead of silently dropping them; honest 403 capability-denied copy; hardened atomic credential-write helper.

### Added

- CRM read and search tools now warn when requested properties don't exist on the object type, instead of silently omitting them. The response carries a structured `propertyValidation` field listing the unknown property names and likely-intended matches (a conservative did-you-mean), validated against the object's live property schema. This is a non-fatal warning — the requested data is still returned — and covers all CRM object types (contacts, companies, deals, tickets, leads, products, line items).

### Fixed

- 403 capability-denied errors (e.g. on tickets, properties, and file reads) now return honest, actionable copy instead of advising users to reconnect. The new message explains that reconnecting won't add a capability that isn't available and names who can fix it (a HubSpot administrator, or the account's plan), so users stop looping on ineffective reconnects.

### Security

- Hardened the vendored atomic credential-write helper to match the upstream canonical copy. Added an `assertTargetIsNotSymlink` policy guard that refuses to write when the credential file path is already a symlink (throws `CREDENTIAL_SYMLINK_REJECTED`); this is a fail-loud guard, not a race-free primitive (the exclusive-create temp open plus rename does the real write-through protection). Also synced `string | Buffer` data support, a temp-path `chmod` before rename, and the guarded `O_NOFOLLOW` symlink-refusal open flag.

## [0.2.1] - 2026-05-29

### Changed

- Fix HubSpot search pagination cursor forwarding

## [0.2.0] - 2026-05-21
### Added
- **hubspot**: Conversations Inbox read tools (FOX-3376) — three new read-only tools let agents pull the actual customer messages on a support ticket so they can draft replies:
  - `list_hubspot_ticket_threads(ticketId)` — `GET /conversations/v3/conversations/threads?associatedTicketId={id}`.
  - `list_hubspot_thread_messages(threadId)` — `GET /conversations/v3/conversations/threads/{threadId}/messages`.
  - `get_hubspot_thread_message_original_content(threadId, messageId)` — fetches the full body when a message is truncated.
  - Adds `conversations.read` to the OAuth read-scope tier. **Existing accounts must reconnect to grant the new scope.**
- **hubspot**: `get_hubspot_line_item` now accepts an optional `associations: string[]` argument (FOX-3354). Pass `['deals']` to resolve a line item back to its parent deal in a single call (forwarded to HubSpot as `?associations=deals`). Default behavior is unchanged for callers that don't pass the argument.

### Changed
- **hubspot**: `get_hubspot_associations` (and `create_hubspot_association` / `delete_hubspot_association`) no longer enum-restrict `fromObjectType` / `toObjectType` to `['contacts','companies','deals','tickets','leads']` (FOX-3354). They now accept any HubSpot object type — including `line_items`, `products`, and custom objects — matching the already-permissive `list_hubspot_association_labels`. This unblocks `line_item -> deal` reads for product-level deal reporting.

## [0.1.2] - 2026-05-14
### Security
- **hubspot**: Pre-publish security remediation closing 10 findings (3 CRITICAL, 3 HIGH, 4 MEDIUM) surfaced in the lens-security review. Triple-reviewer + per-stage fix-cycle. See [docs/plans/260512_hubspot_oss_security_remediation.md](../../../../../desktop/MindstoneRebel-1/docs/plans/260512_hubspot_oss_security_remediation.md) in the host repo for the full audit trail.
  - **C1** — `remove_hubspot_account` auth bypass: scope-check enforced before disk mutation.
  - **C2** — LICENSE attribution corrected from "Salesforce MCP Server" to the actual maintainer.
  - **C3** — `sanitizeEmail` collision detection added with new `TokenFileMismatchError`; `(mtimeMs, size)` cache identity prevents race-window reads.
  - **H1** — Raw email PII removed from logs; replaced with HMAC-SHA256 account hashing keyed by `HUBSPOT_TELEMETRY_SALT` (fail-closed `[salt-missing]` sentinel when env is absent).
  - **H2** — Raw HubSpot API error bodies no longer surface in tool responses or logs; new `summariseHubSpotApiError` whitelist projection (`{operation, statusCode, errorCode, category, requestId}`) swept across `crm`, `file`, `workflow`, `association-v4`, `marketing`, and `knowledge-base` handlers. `Retry-After` header surfaced on 429s; AbortError / ENOTFOUND / ECONNREFUSED / ETIMEDOUT / EAI_AGAIN / ECONNRESET now classify to `REQUEST_TIMEOUT` / `NETWORK_ERROR` instead of `UNKNOWN_ERROR`.
  - **H3** — `npm audit --omit=dev --audit-level=high` is now clean: SDK bumped to `^1.29.0` and 4 transitive dependency overrides applied (`fast-uri@^3.1.2`, `hono@^4.12.18`, `express-rate-limit@^8.5.1`, `ip-address@^10.2.0`). Audit gate added to `prepublishOnly`.
  - **M1** — `requiresAuth` dispatcher gate loosened so refresh-failure handlers can return their full agent-recovery shape (`RefreshNoClientCredsError` → `auth_required`).
  - **M2** — `HUBSPOT_CONFIG_DIR` now validated at startup: realpath + symlink walk + protected-path rejection (`/`, `$HOME`, `$TMPDIR`, `$MCP_WORKSPACE_PATH`); Darwin `/var` ↔ `/private/var` alias normalization.
  - **M3** — Refresh lock-stale window bounded `[30s, 900s]` with structured warnings; enterprise-NFS escape hatch raised post fix-cycle.
  - **M4** — Unbounded fan-out closed: `MAX_FAN_OUT=100` and 1 MiB body cap applied across `file` / `workflow` / `crm` handler families; Zod `maxItems` / `maxLength` added to the matching input schemas; `INPUT_TOO_LARGE` errors now carry field paths.

### Added
- New utility module `src/utils/accountHash.ts` (HMAC-SHA256, hex-decoded salt, 64-char digest, byte-equivalent to host implementation).
- New `src/tools/input-limits.ts` providing `MAX_FAN_OUT` and the 1 MiB body-cap helper.
- 78 new tests covering each finding's positive + recovery path (test count: 120 → 198 → 202).

### Changed
- `prepublishOnly` now runs `npm audit --omit=dev --audit-level=high` in addition to build + test + bridge-string check.

## [0.1.1] - 2026-05-14
### Added
- **hubspot**: Stage 2.5 host-neutrality remediation. Replaces Rebel-branded strings with host-neutral labels and exposes HUBSPOT_SOURCE_LABEL env override.
- **hubspot**: Stage 3 cohort hygiene fixes for v0.1.0. Reads SERVER_VERSION from package.json; adds destructiveHint/openWorldHint sweep; raises request timeout default to 60s with env override.
- **hubspot**: Stage 4 reliability + security hardening for v0.1.0. Adds proper-lockfile credential lock, refresh-failure mapping, schema versioning, and handler-shape correctness across all OAuth-protected tools.
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.
- **registry**: cohort review fixes + Office REBEL_OFFICE_* → MCP_OFFICE_* rename + browser-automation mcpName.

### Fixed
- **hubspot**: align OSS getScopeTier with host consumer matrix. Reads HUBSPOT_SCOPE_TIER first, then matches HUBSPOT_ACCOUNT_EMAIL in accounts.json instead of falling back to accounts[0].scopeTier.
- **hubspot**: close two silent-failure paths surfaced in Stage 5 round-2 review. getAccounts no longer masks corrupt accounts.json as empty list, and getScopeTier fails closed to readonly instead of silently expanding to full.
- **hubspot**: Address 4 CodeQL findings on PR #22 — GraphQL injection, logger redaction, test-harness sanitization. Three high-severity findings (one real GraphQL string-injection, two CodeQL false positives mitigated structurally) plus one medium-severity test-fixture stack-trace exposure.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.1.0] - 2026-05-04

### Added
- **hubspot**: Initial HubSpot MCP connector v0.1.0 — second OAuth connector externalization. Ports bundled HubSpot source to OSS package without callback server (host-orchestrated bridge mode); inherits Slack v0.1.0 patterns.


