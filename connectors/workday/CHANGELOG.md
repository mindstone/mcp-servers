# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.3.4] - 2026-12-15

### Changed

- Worker search now looks through every worker instead of stopping after the first 1,000.

### Changed

- **search**: `list_workday_workers`' `search` now scans every worker instead of stopping after the first 1000, so it no longer misses people on larger tenants. Only the requested page of matches is held in memory. If Workday hands back a page it has already sent the scan stops and the response says it may be incomplete, and cancelling the call stops the scan.

## [0.3.3] - 2026-12-09

### Changed

- Optional host-coordinated sign-in renewal, so connector processes share one renewal; safer refresh timeouts and retry guidance

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- After Workday rejects an access token, the next call requests a fresh one in both standalone and host-coordinated mode.
- Correcting sign-in settings retries a previously rejected renewal without restarting.
- Failed sign-in renewals keep reconnect and retry guidance when the host manages renewal.
- A renewal already in progress no longer saves over a newer sign-in that has its own refresh token.
- With a coordinating host, the connector won't resend a refresh token it knows was rejected or replaced. A refresh token returned by a client-credentials grant is saved even when a renewal coordinator is configured.
- If the coordinating host is temporarily unavailable, or Workday's token endpoint times out, is busy or returns a server error, try again.
- If a renewed access token is refused, the connector keeps the renewed sign-in so it can get a fresh access token on a later request.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- The connector now reads the host app's bridge state file through the shared hardened reader. It refuses a state file that is a symlink, is not a regular file, is larger than 64 KiB or does not match the expected shape (each refusal is logged to stderr with a fixed reason). When the bridge is configured but its state is unusable, the connector reports the bridge as unavailable rather than falling back to an in-memory setup. Text the host bridge sends back (warnings and errors) is now wrapped in an untrusted-content envelope, and a 401 or 403 from the bridge gives a fixed message. Wrapping of the bridge's errors and warnings moves from the configure tool into the shared reader, so they are wrapped once. The old checks that refused a relative or `..` state path are replaced by the symlink and non-regular-file refusals, which the path checks did not cover. When the bridge declines to save a rotated refresh token, a fixed line is now logged to stderr instead of the refusal going unnoticed.

## [0.3.2] - 2026-10-13

### Changed

- Setup keeps the refresh token its validation grant returned, so a rotated token is no longer thrown away and the next grant no longer fails.

### Fixed

- `configure_workday_credentials` now saves and uses the refresh token its validation grant returned (including one issued to a client-credentials setup). Workday can rotate the refresh token on any grant, and setup kept the retired one, so the next grant failed and the user had to reconnect. Setup and the runtime token refresh now share one grant function, which also runs the host DNS guard, and a non-JSON token response is reported as `AUTH_FAILED`. Setup also re-checks the host's DNS before its API probe.

## [0.3.1] - 2026-08-09

### Changed

- Close 5 deferred findings plus the NAT64 guard: vendor-total sanitization, href raw-field removal, Retry-After cap, tenant-name validation, IPv6 transition denies.

### Fixed
- **pagination**: vendor-reported `total` is now shape-validated (non-negative integer) before use — a malformed or out-of-range value falls back to the page length instead of being interpolated raw into the pagination hint or corrupting the search scan-exhaustion check.
- **untrusted content**: `href` no longer stays raw in `pickFields` — no registered tool accepts an href/URL argument, so the round-trip rationale only covers `id`; hrefs are now enveloped like every other vendor-controlled string.
- **rate limiting**: the `Retry-After` retry wait is now capped at the same 8s ceiling as the exponential-backoff branch, and garbage/negative values fall back to the ceiling — a hostile or buggy endpoint can no longer hold a tool call for hours or trigger an immediate retry storm.
- **configuration**: the tenant name is now validated against the tenant-name charset (`letters, digits, "_", "-"`) both at `configure_workday_credentials` and when loading `WORKDAY_TENANT` from env — it is interpolated into URL paths, so URL metacharacters are refused instead of passed through.
- **SSRF hardening**: the IPv6 non-public deny list now also refuses transition prefixes that embed an IPv4 address — NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, IPv4-translated SIIT `::ffff:0:0/96`, Teredo `2001::/32`, discard-only `100::/64`, and IPv4-compatible `::/96` spellings — closing a bypass where a v4 literal in one of these forms fell through to "allowed".

## [0.3.0] - 2026-08-07

### Changed

- Workday connector: canonical result envelopes, untrusted-content fencing, honest client-side search; expanded org/people actions.

### Added
- **tools**: `list_workday_direct_reports` — list a worker's direct reports (`GET /workers/{id}/directReports`), enabling org-chart questions.
- **tools**: `list_workday_time_off` — list a worker's time-off entries from the `absenceManagement/v1` service family; comment/reason free-text fields are excluded from the response.
- **tools**: `list_workday_job_requisitions` — list open roles from the recruiting REST family. The recruiting family version defaults to `v41.2` and is overridable via the new optional `WORKDAY_RECRUITING_API_VERSION` env var (Workday versions this API by platform release).
- **tools**: `list_workday_locations` and `list_workday_jobs` — work locations (core v1 surface) and worker job assignments (`payroll/v2` family).

### Fixed
- **search**: `list_workday_workers`' `search` argument was forwarded to `/workers` as a query param, but the collection documents only `limit`/`offset` — the term was silently ignored. Search now filters client-side (case-insensitive match on name, email, title) over paged results, bounded to 1000 scanned workers, and reports the scan window in the response.
- **metadata**: User-Agent is derived from `package.json` (was hardcoded to 0.1.0); `server.json` no longer marks `WORKDAY_REFRESH_TOKEN` as required, matching the auth model (client_credentials grant when absent).
- **pagination**: `limit`/`offset` now require integers in range (`limit` 1-100, `offset` >= 0) and malformed values are rejected instead of silently clamped; `worker_id` arguments must be non-blank. Vendor-reported totals of `0` are no longer rewritten to the page size.

### Security
- **untrusted content**: object keys inside vendor-shaped response values are now enveloped too. The vendored `wrapUntrustedJsonStrings` matched the canonical helper for values but left keys raw, so a hostile tenant returning a normally-scalar field as an object (e.g. `{"descriptor": {"</untrusted-content>…": 1}}`) could smuggle unenveloped text — including a live close-tag breakout — through a key. Keys are now wrapped recursively, matching the shared reference helper.
- **SSRF hardening**: host validation now also rejects an explicit scheme-default port (`host:443`) — WHATWG URL parsing normalizes it away, so the previous port check could not see it.
- **bridge**: the host-bridge response body is now shape-validated (Zod) — a malformed or non-JSON bridge response fails closed with a connector-authored message — and bridge-authored `error`/`warning` strings are wrapped in `<untrusted-content source="workday-bridge">` envelopes before reaching model-visible output.
- **token handling**: OAuth token responses are now validated (Zod) before caching — a malformed body or an out-of-bounds `expires_in` (accepted range 60s-24h) is refused with a bounded error instead of pinning the cached token open or crashing on a missing `access_token`. Applies to both the token exchange and `configure_workday_credentials`.
- **untrusted content**: the envelope decision in `pickFields` is now a deny-list instead of a field-name allowlist — every string in an allowlisted value (including structured strings like dates and values the vendor returns in an unexpected shape, e.g. an array or object where a scalar was expected) is wrapped in `<untrusted-content source="workday">`, recursively. Only the identity fields `id`/`href` stay raw, so adding a field to an allowlist can never silently create an unenveloped text surface.
- **untrusted content**: Workday-authored text fields (descriptors, titles, emails, statuses, nested reference descriptors) and the echoed search query are now wrapped in `<untrusted-content source="workday">` envelopes with close-tag breakout escaping, so a Workday user who controls such a field cannot inject model instructions into tool output. Identity fields (`id`, `href`) stay raw so the model can round-trip them into later tool calls.
- **error sanitization**: vendor/proxy-controlled error bodies (OAuth `error_description`, JSON error fields, raw text) are no longer propagated into model-visible errors; all API/token errors are bounded, connector-authored messages keyed on status code, and arbitrary thrown error messages are logged to stderr instead of returned.
- **SSRF hardening**: all fetches run with `redirect: 'manual'` and 3xx responses fail closed, so a redirect can never replay the Basic credential or bearer token to an arbitrary host. Host validation now rejects non-canonical IPv4 spellings (short/hex/octal/integer forms), IPv6 loopback/link-local/unique-local/IPv4-mapped literals, ports, and embedded user-info, and a fail-closed DNS re-resolution guard re-checks every A/AAAA record against the non-public range deny list before any credential-bearing request.
- **bridge state**: the host-supplied bridge-state file read is hardened — absolute/traversal-free path required, open-once + fstat + read-through-fd, 64 KiB size cap, strict JSON shape validation (integer port, non-empty token), and every failure logs an explicit stderr warning instead of silently collapsing.

## [0.2.2] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.

### Fixed
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.2.1] - 2026-04-29

### Fixed
- **workday**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.2.1. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.2.0] - 2026-04-11

### Fixed
- **batch3**: fix 4 blocking scrutiny issues for runway, workday, quickbooks
- **bridge**: clean brand references from template and batch1 connectors

## [0.1.0] - 2026-04-09

### Added
- **workday**: externalize Workday MCP connector to standalone package


