# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-11-29

### Changed

- Under Rebel, saves and downloads go where Rebel's own file permissions allow, with its usual approval for other folders; standalone keeps the workspace check.

### Security

- The connector now reads the host app's bridge settings through the shared hardened reader, which refuses a symlinked, oversized or malformed settings file and never follows a redirect off the local machine.
- Authenticated requests go only to OpusClip API paths on the OpusClip API host. An absolute or protocol-relative URL, a backslash, an `@`, or a percent-encoded slash or backslash (for example an ID containing `/`) is refused before any request is made, so the API key is never sent elsewhere.
- Requests to OpusClip that fail without a response, or whose reply stops part-way, now give fixed text (`NETWORK_ERROR`); successful replies that are not valid JSON, including censor and social-copy status bodies, give fixed text (`PARSE_ERROR`). Timeouts, rate limits and authentication errors keep their existing codes. The detail goes to stderr with the API key removed; a JSON parser's message is never logged.
- `opus_download_clip` gives fixed text when the download fails without a response or stops part-way (`DOWNLOAD_NETWORK_ERROR`), or times out (`DOWNLOAD_TIMEOUT`); HTTP-status and size errors keep their codes. The underlying error, which can quote the signed clip URL, goes to stderr only.
- Any other unexpected error now gives fixed text (`UNEXPECTED_ERROR`) instead of its message; the detail goes to stderr with the API key removed.
- Error text from OpusClip (including the validation-error excerpt) and successful replies (job failure reasons, status and other fields, and field names at any depth) have the configured API key replaced with `[REDACTED]`, before any truncation.
- Every message the connector sends, including argument-validation and unknown-tool errors, and every log line has every API key used this session removed, wherever it appears; a key replaced through `configure_opus_api_key` stays removed. Keys shorter than 8 characters are not filtered.
- `configure_opus_api_key` no longer puts the underlying network error text in the result, and replaces the submitted key with `[REDACTED]` in any warning or error text from the host app.

### Changed

- Bridge errors from `configure_opus_api_key` converge on `BRIDGE_ERROR`, carrying the host app's (redacted) reply. `BRIDGE_UNREACHABLE` is kept for a request to the host app that fails outright. `BRIDGE_UNAVAILABLE` is retired: with no usable host app, configure now succeeds and keeps the key only while the connector is running, saying so. `BRIDGE_AUTH_FAILED` is retired: an unauthorized reply is now `BRIDGE_ERROR`. This is an intentional compatibility change for MCP clients that matched those codes.
- The success message says "configured" rather than "configured successfully".
- `opus_get_social_copy_job` describes its `jobId` input.

### Removed

- The unused internal `pollOpusJob` helper.

## [0.3.0] - 2026-11-16

### Changed

- Declare file operands (files/readInputs, files/readModes) so Rebel can hand the connector files outside the workspace, e.g. in linked Spaces.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.

### Changed

- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

### Security

- Files the connector saves (downloaded clips, including ones that replace an existing file) are now created readable only by their owner.

## [0.2.1] - 2026-08-09

### Changed

- Close NAT64 guard + A4 envelope fail-closed sites, A8 download hardening with 2GiB cap, A9 destructiveHint on social-copy jobs.

### Fixed

- The outbound-URL SSRF guard now also refuses IPv6 transition prefixes that embed an IPv4 address — NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, and IPv4-compatible `::/96` — plus the discard-only `100::/64`, closing the gap where e.g. `64:ff9b::7f00:1` (127.0.0.1) or `64:ff9b::a9fe:a9fe` (the 169.254.169.254 cloud metadata endpoint) passed validation.
- Remaining unenveloped upstream-text sites are now enveloped or dropped: unexpected string fields on `opus_export_collection` `contentList` entries (`contentId`/`uriForExport` stay raw for round-tripping), the `opus_remove_clip_from_collection` upstream `status` string, the response-body prefix V8 quotes into JSON parse errors (no longer embedded in the thrown error), and upstream `jobId` values interpolated into the `opus_create_censor_job` / `opus_create_social_copy_job` guidance messages (still raw in the JSON field, shape-gated or enveloped in prose).
- `opus_download_clip` now enforces a 2 GiB download cap while streaming (failing with `DOWNLOAD_TOO_LARGE` and removing the partial file), honours write backpressure (`drain`), and attaches the stream error listener before the write loop instead of after it.
- `opus_create_social_copy_job` is now annotated `destructiveHint: true`, matching `opus_create_censor_job` — it creates a billable generation job on the production account.

## [0.2.0] - 2026-08-07

### Changed

- Opus video clip connector: canonical result envelopes, untrusted-content fencing, and hardening sync; new download action.

### Added
- `opus_download_clip` — download an exported clip MP4 (`uriForExport` URL)
  to a local file, with SSRF validation (HTTPS only, no private/loopback
  hosts, manual redirect handling with per-hop re-validation) and a
  workspace-confined write target.
- `MCP_WORKSPACE_PATH` declared in `server.json` (optional).

### Changed
- `opus_upload_video` now accepts the same typed preference schemas as
  `opus_create_project` (`curationPref`, `renderPref`, `importPref`,
  `uploadedVideoAttr`, `conclusionActions`) instead of untyped
  `z.record(z.unknown())` passthroughs.
- `renderPref` is now `.strict()` — unknown keys are rejected at schema
  level instead of being forwarded to the upstream API.
- `opus_publish_post` and `opus_schedule_post` are now annotated
  `destructiveHint: true` — publishing to a connected social account is a
  production-impacting write.
- `opus_upload_video`, `opus_create_project`, `opus_share_project`,
  `opus_create_collection`, and `opus_create_censor_job` are now also
  annotated `destructiveHint: true` — they create billable projects/jobs
  or change production visibility.
- `opus_get_clips` now surfaces upstream pagination completion metadata
  (`total`/`next`/`limit`) and echoes `pageNum`/`pageSize`, so a truncated
  page is distinguishable from a complete list. String `next` tokens are
  enveloped as upstream-controlled text.
- Poll responses (`opus_get_censor_job_status`, `opus_get_social_copy_job`)
  no longer include the raw `retry_after_header` field; use
  `next_poll_after_seconds`.
- Overwrite downloads are now staged to a temporary sibling file and
  atomically renamed into place only after the bytes have landed, so a
  failed overwrite (expired URL, refused redirect, stream error) leaves
  the pre-existing file fully intact instead of truncated to 0 bytes.

### Fixed
- `opus_upload_video` no longer claims to be idempotent: every invocation
  requests a fresh upload link and creates a new, potentially billable
  project. The cross-call uploadId → project cache behind the old claim
  could never hit (a new uploadId is minted per call) and has been
  removed; the tool description now states plainly that calling it twice
  uploads and bills twice.
- GCS resumable upload recovery: the HTTP client no longer auto-follows
  redirects (308 Resume Incomplete is a control signal the connector must
  see itself, and silently following redirects anywhere else bypasses
  destination validation), and `rawResponse` callers now receive non-2xx
  statuses instead of a collapsed `API_ERROR`, so the committed-offset
  query and GCS error-body surfacing actually execute.
- Upload opens now use `O_NONBLOCK`, so a FIFO swapped in at the source
  path is refused by the post-open `fstat` instead of blocking the open
  forever.

### Security
- `opus_upload_video` previously accepted ANY absolute filesystem path and
  uploaded it to Opus/GCS. Reads are now confined to `MCP_WORKSPACE_PATH`
  (or the system temp directory when unset) with canonical-prefix
  containment, symlink-escape rejection, and a structured
  `PATH_OUTSIDE_WORKSPACE` error. (AGENTS.md invariant #5.)
- External text returned by the Opus API — project/clip titles, brand
  template and collection names, social account display names, generated
  social copy (`title`/`description`/`hashtags`), upstream `error`/`message`
  strings, and raw debug dumps — is now wrapped in
  `<untrusted-content source="…">` envelopes with close-tag breakout
  escaping (AGENTS.md invariant #6).
- `opus_download_clip` writes are confined to the same workspace sandbox and
  never write through a symlink at the target path.
- Envelope coverage extended to every remaining upstream-controlled string:
  HTTP 422 and GCS resumable-upload error bodies, job `status` strings,
  the collections/`get_clips` `next` continuation tokens, unknown vendor
  fields carried by project objects (now enveloped unless they are a
  structural ID/URL/enum field), and unhandled-exception messages. The raw
  `Retry-After` header is no longer echoed in poll responses — only the
  parsed numeric `next_poll_after_seconds` is surfaced.
- Request logging no longer records full URLs (GCS signed/resumable URLs
  carry bearer-like query credentials) — only method, origin, and path —
  and vendor error bodies are no longer logged.
- Upload reads are bound to a single file descriptor: the validated path is
  opened once with `O_NOFOLLOW` + `O_NONBLOCK`, `fstat`-checked on the open
  descriptor, and every byte is read through that fd, so a post-validation
  path swap cannot redirect the upload.
- `opus_download_clip` opens its target with `O_NOFOLLOW`-equivalent flags
  plus a post-open `fstat` regular-file check, closing the
  check-then-open symlink/FIFO swap race (a raced-in symlink now fails
  with `OUTPUT_PATH_IS_SYMLINK` instead of being written through).
- Outbound URL validation (downloads and upstream-supplied GCS upload
  URLs) is now fail-closed: HTTPS without userinfo, refusal of the full
  non-public special-purpose registry (CGNAT, documentation, benchmarking,
  multicast/reserved, IPv6 link-local/unique-local, IPv4-mapped IPv6),
  an OpusClip/GCS host allow-list, and DNS resolution of hostnames with
  every resolved address re-checked (fail-closed on resolution failure),
  applied to the initial URL and every redirect hop.
- Upstream-supplied GCS initiation/session URLs are validated against the
  GCS host allow-list before use, so a poisoned Opus response cannot point
  the connector's fetch at an arbitrary host.

## [0.1.0] - 2026-05-19

### Added
- Initial public release covering the full documented OpusClip API surface.
- 21 tools across configure, brand templates, project lifecycle, GCS resumable
  upload, censor jobs, collections, collection contents, and social posting.
- Single-tool orchestration of the 4-step GCS resumable upload with
  query-committed-offset recovery on ambiguous failures and idempotent
  project creation.
- `pollOpusJob` shared async-job helper with `Retry-After` parsing (seconds
  and HTTP-date) and explicit `next_poll_after_seconds` in responses.
- `UPSTREAM_STATUS_UNKNOWN` observable failure mode for unrecognised job
  statuses (no silent collapse to `pending`).
- Split timeouts: `OPUS_API_TIMEOUT_MS`, `OPUS_UPLOAD_TIMEOUT_MS`,
  `OPUS_BRIDGE_TIMEOUT_MS`.
- Optional host-app bridge (`MCP_HOST_BRIDGE_STATE`) with three distinct
  failure modes (unavailable / unreachable / auth-failed).
