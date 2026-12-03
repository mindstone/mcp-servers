# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.3.0] - 2026-12-03

### Changed

- Writes need no extra setting; the host's permission settings decide. Adds funnel, attribution, annotation, calculated-metric and admin write tools.

### Changed

- Write tools no longer need GA4_ALLOW_WRITES or a confirm argument; they are marked destructive so the host decides when to ask. The connector now requests the readonly and edit scopes together. A setup that still sets `GA4_ALLOW_WRITES` or passes `confirm` keeps working: both are ignored.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- A report task's `name` is passed through unwrapped only when it has the documented `properties/{property}/reportTasks/{task}` shape; any other value is wrapped as outside content.

### Added

- Admin write tools: create, update, and archive or delete key events, custom dimensions, custom metrics, audiences, channel groups, event create rules, data streams, Measurement Protocol secrets, and Google Ads, Firebase, and BigQuery links; update property settings, enhanced measurement, and data retention; create and delete properties; acknowledge user-data collection.
- Read tools for enhanced measurement settings, event create rules, and Measurement Protocol secrets.
- `ga_run_funnel_report` (Data API v1alpha `runFunnelReport`), with event-name step shortcuts, breakdowns, next actions, and trended funnels.
- Annotations, attribution settings, calculated metrics, and event edit rules: list/get plus create, update, and delete; read tools for Google Signals and account data sharing settings.
- Update tools build the update mask from the fields passed and reject empty updates.

## [0.2.1] - 2026-08-10

### Changed

- Drop the over-broad cloud-platform scope from all gcloud sites and bound stderr error logging.

### Fixed
- Setup docs no longer recommend the over-broad `cloud-platform` scope when minting ADC — the connector only needs `analytics.readonly`, so the full-GCP scope is dropped from the `gcloud` command shown in the README and error resolutions.
- Server stderr logging no longer dumps full error objects: unexpected API errors and fatal startup errors are logged as bounded `name: message` strings, so OAuth token-refresh failures can't write `refresh_token`/`client_secret` request config to logs.

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical hardened reference: attribute-bearing close-tag variants (`</untrusted-content foo>`) and spoofed open tags inside wrapped content are now escaped, closing an envelope-breakout gap an LLM parser could read as an envelope boundary.

## [0.2.0] - 2026-08-08

### Changed

- Google Analytics connector: canonical result envelopes, untrusted-content fencing, two v1beta endpoint fixes; expanded audience/report actions.

### Added
- `ga_list_audiences` and `ga_list_channel_groups` (Admin API v1alpha) — list configured audiences (with filter clauses) and channel groups (with grouping rules).
- Audience export tools (Data API v1beta): `ga_create_audience_export`, `ga_get_audience_export`, `ga_list_audience_exports`, `ga_query_audience_export` — user-level snapshots of audiences, including predictive segments.
- Report task tools (Data API v1alpha): `ga_create_report_task`, `ga_get_report_task`, `ga_query_report_task` — asynchronous large exports without synchronous timeouts or the row-volume gate.
- Error-path and per-tool test suites (quota 429, unknown property 404, invalid dimension 400, permission denied, missing property ID, not-yet-ACTIVE export/task queries, row-volume warning and estimate-only paths).

### Fixed
- `ga_list_bigquery_links` and `ga_get_global_site_tag` now call the Admin API v1alpha base: neither resource exists on the v1beta surface, so both tools would fail against the real API.
- `ga_search_change_history_events` no longer silently truncates at the first 100 events — it follows `nextPageToken` until the result set is exhausted.
- Paginated list tools and change-history search now fail observably with `PAGINATION_LIMIT_EXCEEDED` if the API keeps returning a `nextPageToken` beyond a 250-page safety cap, instead of looping forever on a misbehaving upstream.
- `dimension_filter` / `metric_filter` inputs are fail-closed validated against the GA4 `FilterExpression` structure instead of being passed through unvalidated.
- Duplicate report header names (two nameless headers, or a dimension and metric sharing a name) are disambiguated with a ` (2)`-style suffix instead of silently overwriting each other's columns in formatted rows.
- Supplying an external abort signal to an API call no longer disables the 30s request timeout; external aborts are forwarded into the connector's own controller.

### Security
- External text is now returned inside `<untrusted-content>` envelopes: report dimension values (campaign names, page titles, custom-dimension values), user-authored admin display names/descriptions, audience and channel-group definition blobs, custom-definition metadata, and audience-export row values. Metric values and resource identifiers stay raw.
- Vendor error text can no longer reach model-visible output raw: Google API error messages are enveloped (`ga4-api-error`), the `statusText` fallback is replaced with a sanitised status-only message, unparseable response bodies fail closed with `INVALID_API_RESPONSE` instead of leaking parser-generated body fragments, and unexpected runtime errors are logged to server stderr while the model receives a sanitised `UNEXPECTED_ERROR` message.
- The vendor-supplied `error.status` string only becomes the structured error `code` when it matches Google's enum shape (e.g. `PERMISSION_DENIED`); anything else falls back to the numeric HTTP status, so arbitrary vendor text never reaches `code` raw.
- The remaining raw external-text sinks are enveloped: data-stream `webStreamData`/app stream-data blobs (the `defaultUri` is property-editor-authored), the global site tag `snippet`, key-event string default values, custom calculated-metric `expression` fields, and metadata compatibility-name lists.
- The metadata user-authored gate no longer fails open on the vendor-supplied `customDefinition` flag alone: fields with recognised custom `apiName` prefixes (`customUser:`/`customItem:`/`customEvent:`/`calculatedMetric:`) are enveloped even when the flag is absent.
- Resource IDs (property, account, audience, audience export, report task, data stream) are constrained to the `[A-Za-z0-9_-]` charset before URL path interpolation, rejecting path-traversal/query-fragment characters with `INVALID_RESOURCE_ID` whether they arrive via tool arguments or vendor responses.
- Vendor-echoed names used as structural output keys (report dimension/metric header names, audience-export dimension names) and pivot header blobs are enveloped with close-tag breakout escaping.
- `reportMetadata.errorMessage` on report tasks is enveloped before returning.
- `ga_create_audience_export` and `ga_create_report_task` are now annotated `destructiveHint: true` so hosts can gate these quota-charging server-side materialisations behind explicit user approval.
- Audience-export and report-task API responses are validated against Zod schemas at the boundary instead of being TypeScript-cast only.
- All remaining external API responses are now validated the same way (fail-closed `INVALID_API_RESPONSE` on shape mismatch): report rows (`runReport`, pivot, realtime, batch, `reportTasks:query`), every paginated admin list, account summaries, property details, metadata, compatibility, retention settings, global site tag, and change-history pages. A non-string `nextPageToken` now ends pagination instead of being coerced into a query parameter.

## [0.1.1] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.

### Fixed
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.1.0] - 2026-04-29

### Added
- **google-analytics**: Add Google Analytics 4 MCP server. New rebel-oss connector exposing 25 read-only tools across reporting, schema discovery, and admin visibility for GA4.


