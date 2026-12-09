# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.5.1] - 2026-12-09

### Changed

- Optional host-coordinated sign-in renewal, so connector processes share one renewal; safer refresh timeouts and retry guidance

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- After QuickBooks rejects an access token, the next call requests a fresh one in both standalone and host-coordinated mode.
- Correcting sign-in settings retries a previously rejected renewal without restarting.
- Failed sign-in renewals keep reconnect and retry guidance when the host manages renewal.
- If the coordinating host is temporarily unavailable, try again.
- A renewal already in progress no longer saves over a newer sign-in that has its own refresh token.
- With a coordinating host, the connector won't resend a refresh token it knows was rejected or replaced. Failed coordinated saves retain the renewed sign-in for retry and return a plain error without exposing storage details.
- If the service times out, is busy or is temporarily unavailable, try again. If requests keep timing out, check your network connection.
- If a renewed access token is refused, the connector keeps the renewed sign-in so it can get a fresh access token on a later request.

## [0.5.0] - 2026-11-24

### Changed

- Reads the host bridge through the shared hardened reader, warns when a rotated refresh token can't be saved, and lets the host's permission settings decide when to ask before writes.

### Changed

- Write tools no longer tell the model to confirm with the user before calling. They are marked destructive, so the host app's permission settings decide when to ask. Their descriptions still say what each one changes, such as that sending an invoice emails a real customer immediately.

### Security

- Re-synced the vendored `<untrusted-content>` envelope helper with the template: slash-delimited envelope tags inside wrapped content are now also neutralised, so they can no longer be read as an envelope boundary.
- The re-synced helper escapes only the start of an embedded envelope tag (`<\untrusted-content`, `<\/untrusted-content`), so wrapping text that holds many unfinished tags no longer takes quadratic time, and unwrapping gives back the original text exactly.

## [0.4.3] - 2026-10-13

### Changed

- Setup keeps the refresh token its validation grant returned, so a rotated token is no longer thrown away and the next grant no longer fails.

### Fixed

- `configure_quickbooks` now saves and uses the refresh token its validation grant returned. Intuit can rotate the refresh token on any grant, and setup kept the retired one, so the next grant failed and the user had to reconnect. Setup and the runtime token refresh now share one grant function, and a malformed token response is reported as `AUTH_FAILED` instead of being cached. A failed grant now shows only its HTTP status and a standard OAuth error code (never `error_description` or the rest of the body, which can echo credentials), and the host bridge's setup error and warning text is enveloped.

## [0.4.2] - 2026-08-10

### Changed

- Re-sync the vendored envelope helper with the hardened canonical: attribute-bearing close tags and spoofed open tags escaped.

### Fixed

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical hardened reference: attribute-bearing close-tag variants (`</untrusted-content foo>`) and spoofed open tags inside wrapped content are now escaped, closing an envelope-breakout gap an LLM parser could read as an envelope boundary.

## [0.4.1] - 2026-08-08

### Changed

- Enable production writes by default: the QB_ALLOW_PROD_WRITES gate is removed; invocation gating is the host tool-approval layer's job.

### Changed
- **Write gate removed**: the `QB_ALLOW_PROD_WRITES=1` secure-by-default gate (introduced in 0.3.0) is gone. All mutating tools (every `create_*`, `update_*`, and `send_quickbooks_invoice_email`) now execute production writes by default — capability-first, with the host's tool-approval layer as the gate. The `QB_ALLOW_PROD_WRITES` environment variable is no longer read and has been dropped from `server.json` and the README.

## [0.4.0] - 2026-08-07

### Changed

- QuickBooks connector: canonical result envelopes, untrusted-content fencing, sparse updates, minorversion 75; expanded invoice/report actions.

### Added
- `get_quickbooks_report` — financial reports (ProfitAndLoss, BalanceSheet, CashFlow, AgedReceivables, AgedPayables) from the dedicated `/reports` endpoint, which `query_quickbooks` cannot reach. Date-range reports take `startDate`/`endDate`, aging reports take `asOfDate`, and `accountingMethod` is optional.
- `send_quickbooks_invoice_email` — email an invoice to its customer (optional `sendTo` override). Gated behind `QB_ALLOW_PROD_WRITES=1` with `destructiveHint`, since it emails a real customer.
- `download_quickbooks_invoice_pdf` — download an invoice as a PDF, saved to the system temp directory.
- `list_quickbooks_estimates` / `create_quickbooks_estimate` — estimates (quotes), previously reachable only through raw `query_quickbooks`.
- `update_quickbooks_invoice` / `update_quickbooks_customer` / `update_quickbooks_vendor` — sparse updates. When `syncToken` is omitted the entity is read first (QuickBooks rejects stale SyncTokens). Customer/vendor updates can deactivate via `active: false`. All gated behind `QB_ALLOW_PROD_WRITES=1`.

### Security
- The wholesale-wrapped tools (`query_quickbooks`, `get_quickbooks_entity`, `get_quickbooks_report`) now envelope JSON object keys as well as values: the vendored `untrusted-content.ts` helper is restored byte-for-byte to the canonical `_template` reference after drifting to wrap values only, so an API-controlled object key can no longer reach model output unenveloped.
- QuickBooks-authored free text (display names, memos, line descriptions, report cells) is now wrapped in `<untrusted-content>` envelopes before reaching the model (FOX-3490 remediation). Typed entity payloads envelope the known free-text fields; `query_quickbooks`, `get_quickbooks_entity`, and reports envelope every string value wholesale.
- `download_quickbooks_invoice_pdf` no longer writes to a predictable temp path with an unconditional `writeFileSync` (which followed pre-existing symlinks and silently overwrote existing files). Downloads land in a fresh `mkdtempSync` staging directory (mode 0700) under the canonical temp root, opened `O_CREAT|O_EXCL` (mode 0600), fstat-verified, and written through the single descriptor.
- Vendor error text (QuickBooks `Fault` Detail/Message) and Intuit OAuth error descriptions are enveloped in `<untrusted-content>` before they can reach model output, so a compromised API/OAuth response cannot inject instructions or break out of the surrounding envelope.
- Typed entity payloads (`sanitizeQboEntity`) are now sanitized deny-by-default: every string is enveloped unless its key is a narrow structural predicate (IDs, SyncToken, `*Ref.value` markers, enums, dates/timestamps). This closes the allow-list gaps that left `PrimaryEmailAddr.Address`, `PrimaryPhone.FreeFormNumber`, postal-address fields, and any future vendor-defined free-text fields unwrapped.
- Structural values are no longer trusted by key name alone: a value under a structural key (`Id`, `SyncToken`, `TxnDate`, …) that fails a shape check (short punctuation tokens only) is enveloped like free text, so a compromised API cannot smuggle prose or a close-tag breakout past the structural allow-list.
- A 2xx response with a non-JSON body (API or OAuth token endpoint) no longer propagates the runtime's JSON parse error — whose message embeds a snippet of the vendor-controlled body — to model output. The connector now returns a static `INVALID_RESPONSE` / `AUTH_FAILED` error instead.
- `sanitizeQboEntity` no longer returns strings reached as array elements (or bare top-level payloads) raw. With no object key to evaluate, the structural predicate cannot apply, so such strings are enveloped unconditionally — the same behavior `wrapUntrustedJsonStrings` already had. This closes a bypass where a compromised API returning e.g. `{"PrivateNote": ["</untrusted-content> …"]}` could smuggle a live close tag to model output past the deny-by-default sanitizer.

### Changed
- QuickBooks `minorversion` is centralized in one constant and bumped from 65 to 75 (was hardcoded at every call site).
- The `User-Agent` header now tracks `package.json` instead of being pinned to a stale version.

### Fixed
- `server.json` now declares the optional `MCP_HOST_BRIDGE_STATE` / `MINDSTONE_REBEL_BRIDGE_STATE` bridge variables that `src/bridge.ts` reads.
- Write-tool input validation is hardened: dates (`dueDate`, `expirationDate`, report `startDate`/`endDate`/`asOfDate`) must be real YYYY-MM-DD calendar dates, line arrays must be non-empty with finite positive amounts (and positive quantities where applicable), customer/vendor email fields must be valid emails, and `customerId`/`itemId`/`vendorId`/`accountId` on the create tools are alphanumeric-validated before any outbound request.
- List tools (`list_quickbooks_*` and `query_quickbooks`) no longer silently return a truncated first page: output now includes `hasMore` (computed exactly via a one-row probe, not a count-equals-limit guess) plus a `note` with recovery guidance when results were truncated.
- `hasMore` no longer silently degrades to always-false at `limit: 1000`: Intuit caps MAXRESULTS at 1000, so the one-row probe is suppressed at the cap and a full-page heuristic is used there instead.
- `limit` on the list/query tools must now be a positive integer (`limit: 0` and `limit: 1.5` are rejected before any outbound request instead of producing an empty page or a server-side error).
- `download_quickbooks_invoice_pdf` loops `writeSync` until the whole buffer is on disk, so a short write can no longer silently truncate a large PDF.

## [0.3.1] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.

### Fixed
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.3.0] - 2026-05-01

### Fixed
- **quickbooks**: gate production writes behind QB_ALLOW_PROD_WRITES=1 (M3.13)

## [0.2.1] - 2026-04-29

### Fixed
- **quickbooks**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.2.1. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.2.0] - 2026-04-11

### Fixed
- **batch3**: fix 4 blocking scrutiny issues for runway, workday, quickbooks
- **bridge**: clean brand references from template and batch1 connectors
- **ci**: add npm audit step, fix QBOQL injection, add validateHostname, standardize mock keys

## [0.1.0] - 2026-04-09

### Added
- **quickbooks**: externalize QuickBooks MCP connector to standalone package


