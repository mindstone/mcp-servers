# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

In the older security notes, “vendored” means a copied-in helper and “canonical”
means its maintained reference version. An untrusted-content envelope labels
external text as data for the model; an envelope breakout lets that text appear
to end the label early.

## [Unreleased]

## [0.4.4] - 2026-12-30

### Changed

- Check mail sign-in for IMAP and SMTP separately without opening or sending mail.

### Added

- Check the configured IMAP and SMTP sign-in separately without fetching or sending mail.

### Changed

- Update the Zod dependency while preserving the existing mail filters and attachment inputs.

## [0.4.3] - 2026-12-29

### Changed

- Report when search has more results and reject searches the mail server did not complete.

### Added

- Successful email searches always include `hasMore` to show whether another page exists.

### Fixed

- Email search reports an error when the mail server does not complete the search.

## [0.4.2] - 2026-12-21

### Changed

- Drafts and sent emails can place a picture in the HTML body by giving an attachment a content_id.

### Added

- Place inline images inside HTML email bodies when sending or saving drafts.

## [0.4.1] - 2026-12-03

### Changed

- Write tools no longer tell the AI to ask first; the host's permission settings decide. Refreshes cross-spawn in the lockfile.

### Changed

- Tool descriptions no longer tell the assistant to ask before changing the remote account; the tools stay marked destructive so the host decides.

## [0.4.0] - 2026-11-27

### Changed

- Removes the connector's own recipient and hourly-send caps so Rebel's permission bands decide, plus the hardened bridge reader and body cap already on dev.

### Security

- The host bridge state file is now read with the shared hardened bridge reader: a symlinked, non-regular, oversized or malformed file is refused, and the bridge's reply is schema-checked with its text enveloped.
- `email_get_message` caps each text and HTML body it returns at 25 MiB, so one very large message no longer floods the result (for most encodings the rest is not downloaded either, but a quoted-printable body is still read in full); a cut body is listed in the new `bodyTruncated` field, with the cap.

### Changed

- `configure_email_imap` without a host app now says the account is configured for this session only, since nothing saved the password.

### Removed

- Removed the connector's own recipient and hourly-send caps; Rebel's permission bands decide.

## [0.3.4] - 2026-11-13

### Changed

- Values passed back exactly as the connector returned them are now unwrapped, so replies thread and recipients are real. Mailbox names and bridge text are enveloped; errors say what to do next.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- Mailbox names returned by `email_get_mailbox_status`, `email_create_mailbox`,
  `email_rename_mailbox` and `email_delete_mailbox` are now wrapped in
  untrusted-content envelopes, like every other mailbox name the connector
  returns; passing them back to another tool still works.
- `configure_email_imap` checks the shape of the host bridge's reply and
  rejects a malformed one with `BRIDGE_ERROR`; warning, error and
  request-failure text from the bridge is now enveloped.

### Changed

- Unexpected errors now carry `code: "INTERNAL_ERROR"` and a `resolution`,
  like the connector's other errors. The resolution asks the caller to check
  whether the operation partly completed before retrying.

### Fixed

- Values the connector returns inside untrusted-content envelopes, such as a
  message's `messageId` and addresses, can be passed back to any tool as they
  are: every argument that is wholly one envelope (whitespace around it
  ignored) is unwrapped before the tool runs. A reply sent with an enveloped `reply_to_message_id` used to carry the
  envelope in its `In-Reply-To` and `References` headers, so it did not thread,
  and an enveloped address became a garbage recipient.
- `email_send` counts recipients with the same address parser that sends the
  message, so semicolon-separated lists and groups count every address and a
  quoted display name containing a comma counts once. The recipient cap itself
  is unchanged.
- The plain-text fallback for HTML-only messages strips tags in linear time and
  keeps a stray `<` in the text instead of dropping what follows it.

## [0.3.3] - 2026-11-08

### Changed

- Fix approved relative attachment uploads through declared file-read modes.

### Security

- Upgrade the connector's direct Nodemailer dependency to 10.3.1 for sending and saving or updating drafts; consumers receive it with the connector update, without a manual transitive-dependency override. In Nodemailer versions from 3.0.0 up to, but excluding, 10.1.4, crafted recipient addresses could be parsed as a different destination, risking delivery to an unintended recipient ([GHSA-85x2-q946-cp5h](https://github.com/advisories/GHSA-85x2-q946-cp5h)).
- The mailbox client, Imapflow, still installs Nodemailer 8.0.5 for an optional proxy-connection helper that this connector does not use. That nested copy does not parse this connector's recipients. On 7 November 2026, `npm audit --omit=dev` still reports a Critical finding in `proxy-addr` and High findings in `@modelcontextprotocol/sdk`, `body-parser`, `express-rate-limit`, `fast-uri`, `hono`, `imapflow`, `ip-address`, nested `nodemailer`, and `zod`. These audit labels do not establish whether each issue is reachable in this connector. Run that audit command in the connector directory for the current advisory details.

### Changed

- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

## [0.3.2] - 2026-08-10

### Changed

- Re-sync the vendored envelope helper with the hardened canonical: attribute-bearing close tags and spoofed open tags escaped.

### Fixed

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical hardened reference: attribute-bearing close-tag variants (`</untrusted-content foo>`) and spoofed open tags inside wrapped content are now escaped, closing an envelope-breakout gap an LLM parser could read as an envelope boundary.

## [0.3.1] - 2026-08-08

### Changed

- Allow plaintext connections by default: the EMAIL_IMAP_ALLOW_PLAINTEXT gate is removed; TLS defaults are port-derived and explicit overrides win.

### Removed
- **email-imap**: plaintext gate removed — the `EMAIL_IMAP_ALLOW_PLAINTEXT` env var is gone and cleartext ports (`imap_port=143`, `smtp_port=25`) for `provider: custom` are now allowed by default when configured (capability-first: the user's host owns the plaintext decision). TLS remains the default on standard ports.

## [0.3.0] - 2026-08-07

### Changed

- Email IMAP connector: canonical result envelopes, untrusted-content fencing, pagination and attachment handling; expanded mailbox actions.

### Added
- **email-imap**: `email_search_messages` gains `before_uid` cursor pagination (responses now return `hasMore` + `nextBeforeUid` when older pages exist) and `since`/`before` date filters — older history in busy inboxes is now reachable.
- **email-imap**: new `email_delete` tool — moves messages to the account's Trash mailbox when one exists, otherwise marks `\Deleted` and expunges permanently; annotated `destructiveHint: true`.
- **email-imap**: new `email_get_attachment` tool — downloads MIME attachment parts into a fresh, private `email-imap-attachment-*` staging directory created directly under the `MCP_WORKSPACE_PATH` workspace root (or the system temp directory), with sanitized filenames, symlink-safe containment, and a 50 MB per-attachment cap. Attachment metadata from `email_get_message` now includes the `part` identifier this tool consumes.
- **email-imap**: draft management — new `email_list_drafts`, `email_update_draft` (append-first replace), and `email_delete_draft` (permanent; `destructiveHint: true`) tools alongside the existing `email_save_draft`.
- **email-imap**: outbound attachments on `email_send`, `email_save_draft`, and `email_update_draft` — files are read only from inside the workspace sandbox (max 10 files / 25 MB total per message).
- **email-imap**: mailbox management — new `email_create_mailbox`, `email_rename_mailbox`, and `email_delete_mailbox` (`destructiveHint: true`) tools; INBOX is refused for all three.

### Security
- **email-imap**: subject, from/to display names, and attachment filenames returned by `email_get_message`, `email_search_messages`, and `email_get_mailbox_status` are now wrapped in `<untrusted-content source="external-email">` envelopes (previously only message bodies were enveloped), closing the attacker-controlled-header injection gap. The connector's hand-rolled body wrapper was replaced by the canonical vendored `untrusted-content` helper.
- **email-imap**: envelope the remaining server-supplied text fields — Message-ID headers, mailbox names and special-use values from IMAP LIST, and MIME `contentType`/`part` identifiers — and accept their enveloped form back on tool inputs (one envelope layer is stripped). External error text (IMAP/SMTP server responses, vendor SDK messages) is now returned inside an `<untrusted-content source="email-imap:external-error">` envelope instead of as raw model-visible text.
- **email-imap**: re-vendor the canonical strong `untrusted-content` helper — the previous copy's close-tag escaping only covered spaces/tabs, so variants like `</untrusted-content\n>` (newline, carriage return, form feed, vertical tab) could break out of the envelope.
- **email-imap**: outbound attachment reads are no longer check-then-use — files are opened once, verified with `fstat` plus a post-open canonical-containment and inode-identity re-check, and read through that same descriptor (nodemailer receives content buffers, never paths it could re-open after a swap).
- **email-imap**: attachment downloads are staged in a fresh, unpredictable `email-imap-attachment-*` directory created atomically with `fs.mkdtemp` (mode 0700) directly under the canonical workspace root, and the file is created inside it with exclusive-create (`wx`, mode 0600) — no validated user-visible pathname is ever opened, so a planted entry can never be overwritten and a rename-and-replace of any pre-existing directory cannot redirect the write outside the workspace (the parent-directory check-then-use race is removed by construction). A rejected write removes its whole staging directory, leaving no residue.
- **email-imap**: `email_save_draft`, `email_update_draft`, `email_create_mailbox`, and `email_rename_mailbox` now carry `destructiveHint: true` — they mutate the remote account and previously gave hosts no confirmation signal.
- **email-imap**: `email_delete` no longer permanently expunges when the move to Trash fails — a failed recoverable move now aborts with a structured `TRASH_MOVE_FAILED` error and leaves the messages in place, instead of silently escalating to an irreversible delete.
- **email-imap**: message flag keywords are no longer treated as structural metadata — they are server-persisted text writable via `email_set_flags`, so `email_search_messages` now returns them inside per-item untrusted-content envelopes, and `email_set_flags` rejects envelope-marker-shaped keywords before any IMAP write, closing a stored-injection channel. `email_set_flags` also strips one envelope layer from its `mailbox` input (like every other mailbox-taking handler) and is annotated `destructiveHint: true` because `\Deleted` can permanently expunge.
- **email-imap**: `email_move_messages` no longer permanently expunges source messages after an unverified fallback copy — the `\Deleted` + expunge fallback now runs only after the COPYUID map confirms every requested UID landed at the destination, and otherwise aborts with a structured `MOVE_COPY_UNVERIFIED` error leaving the messages in place (the same fail-closed rationale as `email_delete`'s `TRASH_MOVE_FAILED`). The tool is now annotated `destructiveHint: true`.
- **email-imap**: mailbox names validated as non-empty are re-checked AFTER the untrusted-content envelope is stripped, so an enveloped-but-empty value can no longer reach the network as `mailboxCreate('')` / `mailboxDelete('')` / `mailboxRename` — the unwrap-then-validate ordering bug is closed for every mailbox-name input.
- **email-imap**: the 25 MB outbound attachment aggregate cap is now enforced against the descriptor's `fstat` size BEFORE the file's bytes are read, so an oversized in-workspace file is refused without being fully buffered into memory first.
- **email-imap**: `email_set_flags` flag keywords must now match a charset allowlist (`\?[A-Za-z0-9_$.-]+`) instead of only rejecting envelope-marker shapes — IMAP atom-specials (spaces, parens, braces, quotes, list wildcards, CR/LF) are refused before the value reaches the command compiler, so a keyword can never alter the STORE command's structure regardless of how the underlying client serialises ATOM values.

### Fixed
- **email-imap**: mailbox create/rename/delete reject whitespace-only names at schema validation (trimmed before `min(1)`) instead of sending an empty name to the server.
- **email-imap**: `email_search_messages` `limit` must now be an integer between 1 and 500 — fractional values previously truncated to a falsy zero and returned the entire result set.
- **email-imap**: `email_search_messages` without `limit` now returns a default page of 50 instead of the entire mailbox (truncation observable via `hasMore`/`nextBeforeUid`), and `email_list_drafts` is likewise bounded to 50 per call with a `hasMore` signal.

## [0.2.3] - 2026-05-14
### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.
- **registry**: cohort review fixes + Office REBEL_OFFICE_* → MCP_OFFICE_* rename + browser-automation mcpName.

### Fixed
- **email-imap**: harden email_send with destructiveHint, recipient cap, and rate limit (M2.5)
- **email-imap**: wrap email_get_message bodies in untrusted-content envelope (M2.6)
- **email-imap**: count comma-separated addresses in email_send recipient cap (M2-fix-3)
- **email-imap**: drive email_get_message htmlBody presence by MIME, not truthiness (M2-fix-4)
- **email-imap**: provider auto-detect + custom-TLS enforcement (M3.4)
- **email-imap**: close configure_email_imap silent-iCloud parity gap (M3.4b)
- **email-imap**: neutralise untrusted-content close-tag breakout (M3-fix-B)
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.2.2] - 2026-04-29

### Fixed
- **email-imap**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.2.2. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.2.1] - 2026-04-14

### Fixed
- **email-imap**: Upgrade nodemailer from ^6.9.0 to ^8.0.5 to fix high-severity vulnerabilities. Resolves GHSA-mm7p-fcc7-pg87, GHSA-rcmh-qjqh-p98v, GHSA-c7w3-x93f-qmm8, GHSA-vvjj-xcjg-gr5g (all nodemailer <=8.0.4).

## [0.2.0] - 2026-04-11

### Fixed
- **bridge**: clean brand references from template and batch1 connectors

## [0.1.0] - 2026-04-10

### Added
- **email-imap**: externalize Email-IMAP MCP connector to standalone package


