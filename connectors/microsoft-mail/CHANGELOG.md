# Changelog

All notable changes to `@mindstone/mcp-server-microsoft-mail` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- When Microsoft rejects an ID as malformed, the error names the inputs that could be the cause, with their lengths instead of their values, and says how to get a good one instead of asking for a plain retry.

## [0.4.8] - 2026-12-29

### Changed

- Report whether Outlook email searches have more results in Microsoft Search query mode.

### Added

- Email search includes `hasMore` to show whether another page exists.

## [0.4.7] - 2026-12-24

### Changed

- Outlook mail search can now watch for new received mail, so an automation can start when a matching email arrives without asking a model to check.

### Added

- Email search offers a received-mail watch with literal subject matching and IDs that survive folder moves within a mailbox.

## [0.4.6] - 2026-12-21

### Changed

- Drafts and sent emails can place a picture in the HTML body, file attachments on drafts, and clearer sign-in and missing-image errors.

### Added

- Attach local files when drafting or sending email. Place a picture in the HTML body where it belongs using an inline image reference.

### Changed

- `create_draft` and `update_draft` are marked as destructive so the host can apply its permissions for mailbox changes.
- `list_attachments` follows Microsoft Graph pages to list all attachments.

## [0.4.5] - 2026-12-03

### Changed

- Optional host renewal coordination through the shared Microsoft library, so laptop and cloud renew one sign-in without signing each other out.

### Added

- Optional host renewal coordination through `MICROSOFT_RENEWAL_COORDINATOR_STATE` (requires the coordinated-renewal shared library release).

## [0.4.4] - 2026-11-29

### Changed

- Card edits now reach Rebel, so a send you ask for in chat uses the email as you edited it. Built on shared library 0.1.2, which keeps each account's sign-in separate.

### Security

- An attachment's file name and Microsoft's error codes now reach your assistant marked as someone else's text, never as a message from the connector. Attachments are saved with line breaks and angle brackets in the name replaced by `_`, and a very long name is shortened (keeping its extension) so the file still saves.

## [0.4.3] - 2026-11-22

### Changed

- Fix connection and sign-in logs showing your full email (now masked; error text and file paths may still show it), and draft Cancel saying 'Nothing sent' after your assistant sent the original

## [0.4.2] - 2026-11-21

### Changed

- Compose card declares its send so the host can mark a card sent when the assistant sends that same draft; request ids and filters stay single path segments and literals

### Changed

- The descriptions of the tools that send, delete or change what other people see now say plainly what happens: who gets the email, that it is sent straight away and this tool cannot recall it, and where a deleted email goes. `delete_email` with `permanent: true` now says it is deleted with Microsoft's delete request instead of being moved to Deleted Items; Microsoft may still keep it for a time (in Deleted Items or its recoverable items), so this is not a guaranteed permanent erase. `reply_to_email` says a reply goes to the Reply-To address when the email has one, and `set_automatic_replies` says settings left out keep their current values.
- `send_email`, `reply_to_email`, `forward_email`, `send_draft` and `set_automatic_replies` are marked `destructiveHint: true`, because each reaches other people and cannot be taken back. Drafts, moves, flags and read marks stay non-destructive: they change only the user's own mailbox and can be undone.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- Message, attachment and folder IDs are now checked and percent-encoded before they go into a Microsoft Graph address, and an ID that could point the request at another resource (for example one containing `..`, `?` or `#`) is refused with an error that names the argument but not its value. A caller-written `filter`, the search text and the conversation ID are encoded so they cannot add or change query parameters.

## [0.4.1] - 2026-11-06

### Changed

- Compose cards keep the send warning and the failure reason on screen, and Retry sends again when a send is uncertain.

### Fixed

- Compose cards keep failed-send and blocked-send reasons visible when a send is uncertain, and Retry sends again after a failed draft save.

## [0.4.0] - 2026-11-03

### Changed

- Cards keep their send state in every copy and after a restart; a blocked send says why without a Retry that can't work.

### Fixed

- Compose cards hide Retry when sending is blocked by your settings, your organization or security policy. Cancel stays available; a stopped server still offers Retry.
- Send requests declare the host-neutral `_meta: { 'mcp-app/cardOutcome': 'sent' }` outcome.
- Cancel after a draft-save timeout says "Nothing sent" unless an earlier send remains uncertain.
- Compose cards keep their sent status across copies and reloads in supporting hosts. Reloaded cards show the send time without the sent contents. The sender keeps its posted contents even if confirmation arrives after a lost reply; malformed host timestamps omit the date.
- After an unconfirmed send, the check-before-resending notice stays visible while editing and returns on Reopen. Cancel keeps the same reminder. Calls blocked before sending, including `not-dispatched` failures, still say "Nothing sent" unless an earlier attempt may have gone through.

### Added

- The inline compose form (`compose_email`) gains a "Save draft" button
  (between Cancel and Send) that saves the edited email to Outlook Drafts via
  the existing `create_draft` tool instead of sending it. The saved-draft
  confirmation is terminal (no Reopen) so the form can't silently diverge from
  or duplicate the mailbox draft.

### Changed

- The compose form's wording no longer names a particular host app: the
  lost-reply notices now start "No confirmation came back in time…" and the
  unconfirmed-sender notice reads "Couldn't confirm which email account to
  send from. Cancel, then ask your assistant to recreate this draft."

## [0.3.0] - 2026-08-06

### Changed

- Add attachments, draft lifecycle, triage, threads, BCC, OOF; Graph filter/orderby fix; staging-dir downloads; Zod boundaries; four hardening rounds

### Added

- `list_attachments` tool: lists attachment metadata (ID, name, type, size) for a message, so agents can act on `hasAttachments` instead of dead-ending.
- `download_attachment` tool: saves a file attachment into `MCP_WORKSPACE_PATH` (or the OS temp directory when unset) with canonical-prefix containment, filename sanitization, a 25 MB cap, and clear guidance for embedded-message/reference attachments that Graph does not inline.
- `MCP_WORKSPACE_PATH` optional environment variable declared in `server.json`.
- `send_draft` tool: sends an existing draft (`POST /me/messages/{id}/send`), completing the draft lifecycle that previously dead-ended after `create_draft`/`create_reply_draft`.
- `update_draft` tool: patches a draft's subject, body, to/cc recipients, or importance before sending.
- `mark_email_read` tool: marks an email read or unread.
- `set_email_flag` tool: flags an email for follow-up, marks it complete, or clears the flag.
- `get_conversation` tool: lists every message in a thread (oldest first) from a message ID or conversationId.
- `bcc` parameter on `send_email`, `compose_email`, and `create_draft`; the compose view now renders a BCC row (regenerated from `@mindstone/mcp-app-compose`).
- `get_automatic_replies` and `set_automatic_replies` tools: read and set the out-of-office configuration via `mailboxSettings`, including scheduled windows. Both require the `MailboxSettings.Read`/`MailboxSettings.ReadWrite` Graph permissions; when the connected account lacks them the tools return an admin-consent-aware guidance envelope instead of a raw Graph 403.

### Changed

- Graph responses for the new tools (and `create_draft`) are validated with Zod at the boundary instead of cast, per the planned tightening noted in 0.1.1; pre-existing read tools still cast and remain tracked as planned debt.
- Each successful `download_attachment` save leaves its private staging directory (`microsoft-mail-attachment-*`) under the workspace root in place — by design, so the saved file survives — but repeated downloads accumulate directories there; prune them as part of normal workspace housekeeping.

### Fixed

- `get_conversation` and `list_emails` (when a `filter` is supplied) no longer send `$orderby` alongside `$filter`: Microsoft Graph rejects that combination with HTTP 400 `InefficientFilter`, which made `get_conversation` fail on every live call and `list_emails` fail for any filtered query. Results are now sorted client-side by `receivedDateTime` (oldest first for conversations, newest first for `list_emails`). Note the sort is page-local: Graph applies `$top` before the client-side sort, so a filtered result is the sorted view of the returned page rather than a globally ordered scan (now documented in the README). The unfiltered `list_emails` path still lets Graph sort server-side.
- Error guidance for Graph's `InefficientFilter` rejection now names the actual cause (the filter is too complex, e.g. combined with a sort order) and suggests simplifying or removing the `filter`, instead of pointing at retry/re-authentication, which cannot resolve this failure class.
- A Graph response that fails Zod boundary validation is now always classified as a schema-validation failure, even when the attacker's value embedded in the Zod error text happens to contain the `InefficientFilter` trigger phrase; previously the filter check ran first on the raw error message and could misroute such a failure (and its raw issue details) down the filter path.
- A non-2xx response on the `download_attachment` content or metadata stream now surfaces the upstream error detail (enveloped as untrusted content) instead of degrading to a bare `Microsoft Graph API error (HTTP <status>)` — or, for 403s, an empty envelope: the Graph SDK throws these errors with the response body still an unread stream, which is now drained (with a hard byte cap) into text before classification, also releasing the underlying socket.
- Generic non-auth failures (filesystem errors, malformed Graph responses, validation failures) no longer mention re-authentication at all; the guidance now covers retry and argument verification only, and the failures where re-authentication genuinely helps are routed to the dedicated auth-required response. Graph 403 permission denials on the generic path are answered with connector-local guidance explaining that re-authenticating the same account will not change the outcome (previously the shared formatter advised disconnecting and reconnecting the account on every 403).
- `set_automatic_replies` scheduled windows are validated and normalized: inputs must be ISO 8601 date-times, explicit offsets are converted to UTC (previously an offset such as `+02:00` was passed through verbatim while declaring `timeZone: 'UTC'`, mislabeling the instant), and a start that is not earlier than the end is rejected before calling Graph.
- Recipient fields (`to`/`cc`/`bcc` on `send_email`, `compose_email`, `create_draft`, `update_draft`, `forward_email`) now require trimmed, well-formed email addresses (max 254 chars each, max 500 per field) instead of accepting arbitrary strings.

### Security

- `download_attachment` no longer materializes the full attachment JSON (with inline base64 `contentBytes`) in memory: metadata is fetched without `contentBytes`, an oversized declared size is rejected up front, and the bytes are streamed from the `$value` endpoint with a hard 25 MB cap that aborts the stream the moment it is exceeded.
- `download_attachment` now writes with an atomic exclusive create (`O_CREAT|O_EXCL` through the opened file descriptor) instead of a check-then-`writeFile` sequence, so a symlink or hardlink planted at the destination path can no longer cause an arbitrary file overwrite.
- Attacker-controlled attachment names are now wrapped in an untrusted-content envelope on every `download_attachment` error path (previously interpolated raw into model-visible error text).
- Graph responses that fail Zod boundary validation no longer echo raw issue details (which can contain attacker-controlled values) into model-visible error text; the failure class is reported and field paths are logged locally instead.
- `download_attachment` now stages every save in a fresh, unpredictable private directory created atomically with `fs.mkdtemp` (mode `0700`) directly under the canonical (symlink-resolved) workspace root, carrying over only the attachment file name; `savedTo` reports the path inside that staging directory. Because the connector invents the directory name, there is no validated user-visible pathname for a local attacker to pre-plant, rename, or symlink-swap between validation and the write syscall — the parent-directory check-then-use race is removed by construction, with no descriptor-relative APIs, so the tool saves safely on every platform (this supersedes the interim descriptor-pinning approach, which had to refuse non-Linux saves outright). The file is created with `O_CREAT|O_EXCL` (mode `0600`), so a pre-existing same-named file or symlink is never touched and overwrite is impossible; a failed write removes its whole staging directory, leaving no residue.
- `download_attachment` metadata responses are now streamed with a hard 1 MB cap instead of being materialized as unbounded JSON (`$select` is not a transport limit), and a non-JSON metadata body fails closed with a trusted message rather than a parse error that can echo upstream body fragments.
- Auth-classified Graph errors (consent/tenant 403s, expired tokens) now wrap the formatted upstream error message in an untrusted-content envelope on the `auth_required` response path; previously the shared formatter's output — which embeds the upstream Graph error-body message raw — was passed into model-visible JSON unwrapped.
- Attacker-controlled attachment `@odata.type` and `contentType` values are now wrapped in untrusted-content envelopes everywhere they surface (previously interpolated raw in the unsupported-type error and returned raw by both attachment tools), and upstream Graph error-body messages on the generic failure path are enveloped instead of interpolated raw.
- `download_attachment`'s success message no longer echoes the attachment file name: the filename sanitizer constrains the name lexically (no separators, `..`, leading dots, NUL) but cannot neutralize attacker-authored prose, so the message now names only the connector-invented staging directory. `savedTo` still reports the real path (the host needs it), and the raw name surfaces only inside the untrusted-content envelope.
- The `download_attachment` metadata `$select` now explicitly requests `@odata.type`: the not-a-file-attachment guard reads that annotation, so the request must ask for it rather than rely on the server's default projection (a server omitting it would have silently failed the guard open).

## [0.2.0] - 2026-07-29

### Changed

- Add compose_email interactive draft view (MCP App iframe) via the shared mcp-app-compose generator

### Added

- `compose_email` tool: opens an editable draft in an interactive compose view (MCP App served at `ui://microsoft-mail/compose-email`) so the user reviews and edits before the form itself calls `send_email`. The view HTML is generated at build time from the shared `@mindstone/mcp-app-compose` package (CC but no BCC — `send_email` has no BCC parameter — and no provider deep link), with a `--check` drift gate wired into `pretest`.

## [0.1.2] - 2026-07-03

### Changed

- Envelope external Microsoft 365 content in <untrusted-content> before returning to the model; float microsoft-shared to ^0.1.0 (0.1.1).

## [0.1.1] - 2026-05-19

### Documentation

- Rewrote `README.md` to follow the structure in [`docs/CONNECTOR_README_GUIDE.md`](../../docs/CONNECTOR_README_GUIDE.md): added an npm-version badge, an italic positioning line, the `## Status` block with hyperlinked evidence and `Hosts tested` / `Machine-readable` rows, a `## Why this exists` section, an `## Example interaction` block, `## Host configuration examples` (Claude Desktop / Cursor and local development), the `(12)` tool count in the `## Tools` heading, and a `## Security notes` section.
- Added the connector to the table in the repo-root `README.md`.

### Planned
- Migrate to `@mindstone/mcp-server-microsoft-shared` from its npm-registry version once `0.1.0` of the shared package is published; the `0.1.0` cohort port currently consumes the shared package as a packed `file:` dependency.
- Tighten Zod validation of Microsoft Graph response payloads in `0.2.0` or later.

## [0.1.0] - 2026-05-19

Initial public release of the Microsoft 365 Outlook Mail MCP server. Twelve tools across mail listing, search, send, reply, forward, draft, move, and delete via Microsoft Graph.

### Added
- Twelve mail tools: `authenticate_microsoft_account`, `list_emails`, `get_email`, `send_email`, `search_emails`, `reply_to_email`, `forward_email`, `delete_email`, `list_folders`, `move_email`, `create_reply_draft`, `create_draft`.
- Host-orchestrated OAuth handoff: `authenticate_microsoft_account` returns the structured `auth_required` envelope so the host runs the desktop OAuth flow.
- Token-refresh fail-closed mode via `MICROSOFT_DISABLE_REFRESH=1` (defaults to off; the cloud surface flips it on so tokens cannot rotate without the desktop session).
- Cohort 60s upstream-request timeout with `MICROSOFT_REQUEST_TIMEOUT_MS` override; abort signals compose via `AbortSignal.any()`.

### Security
- Uses the new `McpServer + registerTool + Zod` SDK pattern (cohort `MCP_SERVER_STANDARD`).
- Reads version from `package.json` via `createRequire(import.meta.url)`, so the reported server version cannot drift from the npm artifact.
- Internal-reference scan enforced as part of `npm run build` to block host-internal bridge symbols and workspace paths from shipping in the published tarball.
