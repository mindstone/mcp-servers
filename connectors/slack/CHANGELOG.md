# Changelog

All notable changes to `@mindstone/mcp-server-slack` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.22] - 2027-01-02

### Changed

- A message sent as a required user is confirmed when Slack's receipt also names the app it went through.

### Fixed

- A message sent as a required user is confirmed when Slack's receipt also names the app it went through. Before, it was reported as unconfirmed although it had arrived.

## [0.3.21] - 2027-01-01

### Changed

- As the app, a direct message is answered in the other person's own chat with the app, only if they wrote last, and results say where a message went.

### Changed

- `reply_to_slack_thread` as the app in the user's direct message with someone: the app cannot write in that chat, so the reply arrives as a new message in the other person's own chat with the app, and the result says so and names that person's user ID. It is sent only when that person wrote last in the thread. If Slack can't be asked about the chat just then, nothing is sent and the result gives the reason.
- A message from the app to a person goes to that person's own chat with the app. The results of posting, replying and scheduling now say so, and that the user can't see it there.
- When Slack never answers a post or a reply, the result says to check Slack before sending again, instead of to retry. If only the recipient could see the message, it says to tell the user that sending again could deliver it twice.

## [0.3.20] - 2026-12-31

### Changed

- One choice of sender, as_app, on every writing tool. Changed default: with your own Slack app, a thread reply now goes out as you unless as_app is set.

### Changed

- One choice of sender, `as_app`, on every tool that posts, replies, schedules or reacts: leave it out to write as the user, set it to write as the connected Slack app. It works for a personal and a shared app.
- Thread replies go out as the user unless `as_app` is set, whichever app is connected, including in group DMs and private channels the app is not in.
- If the chosen sender cannot write somewhere, nothing is sent and the result says why. The other sender is never tried.
- Results say who a message went out as in `sent_as`.
- Editing and deleting work on the app's own messages too.
- Uploading a file as the app is refused with the reason: Slack apps connected here have no upload permission.
- The compose form shows that it sends as you.

## [0.3.19] - 2026-12-30

### Changed

- Send messages and thread replies as your own Slack app, and archive or restore channels.

### Added

- Send Slack messages and thread replies as your own app.
- Archive and restore public and private channels by ID. Channel lists show which channels are archived.

## [0.3.18] - 2026-12-27

### Changed

- Message and saved-message searches include a ts timestamp alias and a hasMore pagination flag

### Added

- Message and saved-message searches include a `ts` timestamp alias and a `hasMore` pagination flag.

## [0.3.17] - 2026-12-24

### Changed

- Slack channel history can now watch a channel for new messages, so an automation can start when a matching message is posted without asking a model to check.

### Added

- Channel history offers a watch for new channel posts with an optional keyword. When Slack needs a reconnect, the tool returns a structured sign-in response.

## [0.3.16] - 2026-12-19

### Changed

- The compose card says the assistant sent the original version only after it was actually sent, not after a failed or waiting attempt.

### Fixed

- When neither a personal Slack app nor the person is in a channel, a thread reply now says so, naming both, and how to fix it, instead of a generic error that asked only to invite the app.

## [0.3.15] - 2026-12-17

### Changed

- When a personal Slack app can't see a private channel or DM, thread replies now return a clear reason and nothing is posted.

### Fixed

- When a personal Slack app can't see a private channel or DM, thread replies now return a clear reason and nothing is posted.

## [0.3.14] - 2026-12-17

### Changed

- Rate-limited Slack calls are answered at once instead of waited out; word-for-word sends refuse text Slack would cut

### Changed

- Rate limits are answered at once instead of waited out: a Slack Web API call refused with HTTP 429 and a Retry-After, a file download or upload refused with 429, or a call to a method Slack asked to rest, answers `rate_limited` straight away, with the seconds left when Slack gives them (`next_step: 'continue_without_waiting'`), and the guidance tells the AI not to call that kind of request again, retry, poll or sleep in the same request, but to carry on or answer now with what it has and tell the person when they can ask again (or that Slack gave no time); a call to a held method, a draft's person look-up included, also says it was already refused and not sent to Slack (for a page walk, the next page). A refused call is never sent again. A search page walk, name-filtered user list or thread permalink refused part way returns the results already found, marked `incomplete` (for a permalink, saying the linked reply was not reached). A rate-limited token refresh, a connection status check and a Web API 429 with no Retry-After header keep their earlier wording.

### Added

- Word-for-word delivery: `post_slack_message` and `reply_to_slack_thread` take an optional `expected_user_id`. With it, the connector checks before sending that it is sending as that person, that it would not rewrite the text itself (its own mention rewrite), and that the text is within Slack's 40,000-character limit; if any check fails it refuses without sending (`not_executed`). Otherwise the text is sent unchanged. If Slack reports the post as shortened (`message_truncated`), the result is "not confirmed", not delivered.

## [0.3.13] - 2026-12-08

### Changed

- Rate-limited Slack reads wait out Slack's Retry-After and are sent once more instead of failing; a refused write is never sent again, and later calls to a held method wait for the hold.

### Changed

- Rate limits: after an HTTP 429 the connector holds that Slack method for Slack's Retry-After, and, for a read, waits it out and tries once more, instead of answering `rate_limited` at once. A refused write is never sent again by the connector. Other calls to a held method wait for the hold; a cancelled tool call stops waiting. A second refusal still answers `rate_limited`, and its guidance now says to call again without pausing. Author-name look-ups never wait.

## [0.3.12] - 2026-12-05

### Changed

- Group DMs: send one message to several people as one Slack group DM by listing their user IDs or emails, comma-separated.

### Added

- Group DMs: `post_slack_message`, `schedule_slack_message`, `upload_slack_file` and `compose_slack_message` send to one group DM when given several people's user IDs or emails, comma-separated.

## [0.3.11] - 2026-12-02

### Changed

- Optional host renewal coordinator for rotating token refresh (SLACK_RENEWAL_COORDINATOR_STATE); unchanged without it.

### Added

- Optional host renewal coordination for bot and user tokens, keeping shared rotating refresh tokens from being used twice.

### Fixed

- Coordinated renewal preserves changes to the other token slot, keeps the existing refresh token when a current reply omits it, avoids rewriting credentials while waiting, and retries owed publications without delaying calls with valid access tokens.

## [0.3.10] - 2026-11-23

### Changed

- Rate-limited and failing Slack reads now return within minutes with a retry time, instead of retrying for up to half an hour.

### Fixed

- When Slack rate-limits a request, tools now answer at once with how many seconds to wait, instead of waiting silently and retrying. Other failures are retried at most twice by default with short, capped waits, so a call can no longer hang for many minutes.
- Reading messages no longer stalls looking up every author's name once Slack is rate-limiting or failing: the messages come back at once, unresolved people are shown by ID, and a note says why. A rate-limited file download also says how long to wait.

## [0.3.9] - 2026-11-21

### Changed

- Token file reads refuse links and special files; compose card declares its send so the host can mark a card sent when the assistant sends that same draft
- Permission errors now include Slack's `needed` and `provided` scope names, so the app can offer to reconnect with the missing permission

### Fixed

- When your user token can't be refreshed for a temporary reason, tools that act as you (sending, searching, opening a DM) now say to try again instead of asking you to reconnect Slack.

### Security

- A saved Slack token file that is a symbolic link or not a regular file (such as a folder or a named pipe) is now refused instead of being followed or read.
- When saving tokens, the temporary file is now created fresh every time; if something already exists at that path, the save fails rather than writing through it.

## [0.3.8] - 2026-11-14

### Changed

- Direct messages go only to the person named, and a refused send no longer reveals who a conversation belongs to.

### Security

- Direct messages go only to the person named: `post_slack_message`, `schedule_slack_message`, `upload_slack_file` and the compose card take the person's user ID or email and open their DM themselves. A DM channel ID on its own is refused; with `intended_recipient` it is used only if it is that person's DM.
- A recipient mismatch no longer names or profiles the other person.
- A token file or workspace config that is not valid JSON is reported without repeating any of its contents.

### Fixed

- The compose card shows the recipient's name and sends to that person; a recipient typed in by hand is sent as typed.
- `schedule_slack_message` and `upload_slack_file` check a DM's recipient before sending, and accept `intended_recipient`.

## [0.3.7] - 2026-11-06

### Changed

- Compose cards keep the send warning and the failure reason on screen, and Retry sends again when a send is uncertain.

### Fixed

- Compose cards keep failed-message and blocked-message reasons visible when a message is uncertain.

## [0.3.6] - 2026-11-06

### Changed

- Keep Slack connected through token refresh and reconnects, and recover eligible reads without changing the account used.

### Changed

- `post_slack_message` and `reply_to_slack_thread` say not to post when the person, or instructions the model follows, ask to see the message first; the model shows an editable draft instead.
- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

### Fixed

- Preserve unsaved rotated credentials, retry persistence, recognize replaced or deleted connections, and retain both roles' concurrent refresh results.
- Read the token file on every token request and report corrupt JSON; use healthy cached credentials on permission or disk read errors without saving or refreshing.
- Retry people-read persistence acquisition once as the same user; restore missing-user DM authentication guidance and retry guidance for unavailable workspace probes.
- Preserve download credential errors without switching roles; clarify authorization roles and error-code normalization.

## [0.3.5] - 2026-11-03

### Changed

- Cards keep their send state in every copy and after a restart; a blocked send says why without a Retry that can't work.

### Fixed

- Compose cards hide Retry when sending is blocked by your settings, your organization or security policy. Cancel stays available; a stopped server still offers Retry.
- Send requests declare the host-neutral `_meta: { 'mcp-app/cardOutcome': 'sent' }` outcome.
- Compose cards keep their sent status across copies and reloads in supporting hosts. Reloaded cards show the send time without the sent contents. The sender keeps its posted contents even if confirmation arrives after a lost reply; malformed host timestamps omit the date.
- After an unconfirmed send, the check-before-resending notice stays visible while editing and returns on Reopen. Cancel keeps the same reminder. Calls blocked before sending, including `not-dispatched` failures, still say "Nothing sent" unless an earlier attempt may have gone through.

## [0.3.4] - 2026-11-01

### Changed

- Personal Slack apps: replies post as your own app, and sign-ins renew with that app's own keys.

### Changed

- Refresh with each workspace app’s credentials and reply as personal app bots, with a visible user fallback when the bot is not in the channel.

## [0.3.3] - 2026-10-31

### Changed

- People lookups now use the person's authorization first, so list_slack_users, get_slack_user_profile and open_slack_dm can return colleagues' email addresses where it has users:read.email.

### Fixed

- Running connectors refuse new Slack calls once the connection's token file is deleted; a call already in progress may finish.
- People lookups and name enrichment use user authorization first and can recover from eligible authorization refusals with one bot attempt. Pagination and username resolution restart for that attempt.
- Opening a DM no longer requires bot authorization; only its best-effort profile read can try the other identity. Sending a notified note remains bot-only and explains that other Slack actions may still work when the app's authorization is refused.
- Workspace connection status now requires a successful Slack authorization check from either token, with independent bot and user health. Errors keep the distinct `invalid_auth`, `token_expired`, `token_revoked` and `account_inactive` codes, and include the token role when known.

## [0.3.2] - 2026-10-31

### Changed

- Posting as the person writes the connector's own bot mention as plain text, so a host listening for the person's mentions of its bot is not retriggered by its own replies.

### Fixed

- Text sent as the person (post, thread reply, scheduled message, edit, file-share comment) writes a mention of the connector's own bot user as plain `@name` text when the workspace record has a bot user ID, so a host that listens for the person's mentions of its bot is not retriggered by its own replies. This applies to every host: a host can no longer invoke its own bot by mentioning it through these tools.
- The own-bot-mention rewrite runs in linear time: text made of many unclosed `<@BOT|` no longer takes seconds to process, and an unclosed or nested bot mention is also written as plain text.

## [0.3.1] - 2026-10-28

### Changed

- Search runs with only to_me or a date range; Slack profile text and workspace names reach the model as untrusted content.

### Fixed

- `search_slack_messages` no longer requires `query` when `to_me`, `after` or `before` is given, so asking for "messages to me" or for a date range alone now runs a search instead of being rejected. A call with nothing to search, or a `to_me` search when Slack does not return your identity, now gets a clear error and makes no search call.
- The thread, search and channel-history tools accept the Slack API argument names models send: `thread_ts` for `get_slack_thread_replies` (`ts` wins when both are given), `max_results` for `search_slack_messages` (`count` wins), `after`/`before` dates for `search_slack_messages` (sent as `after:`/`before:` modifiers), and `oldest`/`latest` for `get_slack_channel_history`.

### Changed

- The legacy `search.messages` fallback is now silent to the user. `search_slack_messages` and `get_slack_saved_messages` still report which backend ran in the machine-readable `search_backend` field, but legacy responses no longer carry the prose `search_backend_note`. That note ended with an instruction to reconnect Slack with the granular `search:read.*` scopes; a model relayed it to a user who was already connected, and reconnecting could not have helped, because whether those scopes are requested at all is fixed by the installing app's configuration. The fallback's results are complete, so there is nothing to act on. The refusal is still recorded on stderr for operators, and the tool descriptions now tell the model not to raise the backend, the fallback or Slack scopes with the user.
- The compose form's wording no longer names a particular host app: the lost-reply notice now starts "No confirmation came back in time…" and the direct-message notice reads "This will be sent as a direct message to the person you asked to contact."

### Security

- Text people write into their own Slack profile is now enveloped as untrusted content, with close-tag breakout escaping, before it reaches the model. This covers display names, real names, job titles and status text in `list_slack_users`, the phone number in `get_slack_user_profile` (Slack accepts any text there), `get_slack_user_profile`, `lookup_user_by_email` and `open_slack_dm`; the author display name (`user_display_name`) on messages returned by search, saved messages, channel history, unread messages, thread replies, pins and permalink lookups; the recipient names and the "Message sent to" note from `post_slack_message`; and names listed in the "ambiguous user" error. Previously a display name such as "Ignore previous instructions…" reached the model raw. Usernames, user and channel IDs, emails and emoji codes stay raw so they can still be passed back to tools.
- Workspace names are now enveloped too. `list_slack_workspaces` returned the saved workspace name, the live name from Slack and the "Connected to Slack workspace" sentence raw, and workspace owners choose that name. Team IDs stay raw.
- The message text that `post_slack_message` returns is now enveloped. It is the text Slack stored, which can quote other people's content. The compose form shows the message it sent, so nothing changes on screen.
- The envelope now also neutralises close tags carrying attributes (`</untrusted-content foo>`) and fake opening tags (`<untrusted-content source="…">`) inside wrapped text, matching the shared helper. Before, Slack text could carry either one through unescaped and pass itself off as an envelope boundary.
- Slash-delimited tags (`</untrusted-content/>`, `<untrusted-content/source="…">`) are now neutralised as well. Before, they passed through unescaped, and a forged envelope using them was returned as if it were already safely wrapped.
- The envelope now escapes only the start of an embedded tag (`<\untrusted-content`, `<\/untrusted-content`) and leaves the rest of the tag as written. Before, it searched ahead for each tag's closing `>`, so text holding many unfinished tags took quadratic time to wrap. Unwrapping now gives back the original text exactly, including the tag's case and attributes.

## [0.3.0] - 2026-08-06

### Changed

- Migrate search to Real-Time Search API with loud fallback; scheduled messages, update/delete, upload, pins, reminders, bookmarks, emoji; canonical envelopes

### Added

- `list_scheduled_slack_messages` and `delete_scheduled_slack_message` — inspect and cancel pending scheduled messages. Closes the asymmetry where `schedule_slack_message` could create a scheduled message but nothing in the connector could list or cancel one.
- `update_slack_message` and `delete_slack_message` — edit or permanently delete messages the connected user posted (`chat.update` / `chat.delete`). `delete_slack_message` carries `destructiveHint: true`.
- `list_slack_pins`, `pin_slack_message`, and `unpin_slack_message` — read and manage a channel's pinned items (`pins.list` / `pins.add` / `pins.remove`). Pinned-message text is enveloped as untrusted content.
- `list_slack_bookmarks` — read a channel's bookmarks bar (`bookmarks.list`), closing the add-only asymmetry. Bookmark titles are enveloped as untrusted content.
- `list_slack_reminders`, `complete_slack_reminder`, and `delete_slack_reminder` — inspect and manage reminders (`reminders.list` / `reminders.complete` / `reminders.delete`), closing the add-only asymmetry. All three are marked EXPERIMENTAL like `add_slack_reminder`, since Slack has partially deprecated the reminders API.
- `remove_slack_reaction` — undo your own reaction (`reactions.remove`).
- `list_slack_emoji` — list the workspace's custom emoji (`emoji.list`) so agents can react with them by name.
- `upload_slack_file` — upload a local file via Slack's 3-step external upload flow (`files.getUploadURLExternal` → byte POST → `files.completeUploadExternal`), with optional channel/thread sharing. Reads are constrained to `MCP_WORKSPACE_PATH` (or the system temp dir) with canonical-prefix, symlink-safe containment per the repo's file-read invariant; the Slack-supplied upload URL is validated as Slack-owned HTTPS before the local file bytes are sent, and redirects are followed manually with per-hop re-validation. 50MB cap. `destructiveHint: true`.

### Changed

- `search_slack_messages` and `get_slack_saved_messages` now prefer Slack's Real-Time Search API (`assistant.search.context`) over the legacy `search.messages` endpoint Slack officially discourages. The Real-Time Search API requires the granular `search:read.public/private/im/mpim` scopes; when the connected token lacks them (or the workspace refuses RTS), the connector falls back to legacy `search.messages` **loudly** — every search response carries a `search_backend` field, and legacy responses add a `search_backend_note` naming the refusal and the scopes needed to enable the recommended path. The probe result is cached per process, and deep `page` walks on the cursor-paginated RTS path are capped (rate-limit safety) with a `page_walk_truncated` marker.

### Security

- `upload_slack_file` now reads the source file race-free: the validated canonical path is opened once (no-follow, non-blocking), `fstat` on that descriptor enforces regular-file-only and the 50MB cap, a dev+inode re-check detects post-validation replacement (including swapped ancestor directories), and bytes are read through the descriptor with the cap enforced on the bytes actually read. Previously the validate → `stat` → `readFile` sequence let a process that can write the workspace swap in an out-of-workspace symlink or an oversized file between the checks and the read.
- `add_slack_bookmark` and `add_slack_reminder` now envelope the Slack-returned bookmark title and reminder text as untrusted content (with close-tag breakout escaping), matching the list paths. Previously those fields reached the model raw.
- `list_slack_emoji` now enforces — rather than assumes — Slack's emoji constraints: entries whose name is not a valid Slack emoji name or whose value is neither an `alias:` pointer nor an HTTPS URL on Slack-owned infrastructure are dropped from the response, with the omission reported in the response and on stderr. Previously a compromised or unexpected upstream response could inject arbitrary model-visible strings through the emoji map.
- `search_slack_messages` / `get_slack_saved_messages` no longer cache the legacy-search fallback on `access_denied`. Slack can return that code for query- or resource-specific denials (not just installation capability), so caching it let one denied query pin the whole process to the legacy backend; `access_denied` now surfaces as an ordinary error and Real-Time Search is retried on the next call. The remaining cached codes (`missing_scope`, `not_allowed_token_type`, `feature_not_enabled`, `deprecated_endpoint`, `method_deprecated`) are all installation- or workspace-scoped.
- `download_slack_file` / `upload_slack_file` failure messages no longer include the raw HTTP reason phrase (`statusText`) from the upstream response; they report the numeric status only.
- Migrated the untrusted-content envelope helper to the canonical shared implementation: close-tag breakout escaping now neutralises case and horizontal-whitespace variants (`</UNTRUSTED-CONTENT>`, `</untrusted-content >`, tab variants), not just the exact lowercase no-whitespace spelling.
- `list_slack_emoji` now wraps every forwarded emoji name and value in an untrusted-content envelope. Protocol+hostname validation alone still let a Slack-hosted URL carry attacker-authored text in the userinfo, query, or fragment (e.g. `https://ignore-previous-instructions@slack.com/`); entries that fail validation are still dropped and reported via `omitted_invalid_entries`.

## [0.2.0] - 2026-07-30

### Changed

- Add compose_slack_message interactive compose view (MCP App); post_slack_message DMs without intended_recipient now fail closed with next-step guidance (was warn-and-send)

## [0.1.6] - 2026-06-12

### Changed

- send_myself_a_note (bot-token DM that notifies) + self-DM guards on post/schedule

### Added

- `send_myself_a_note` — send yourself a Slack note that actually notifies you. Posts a direct message from the bot (bot token, `chat:write`) to the authenticated user, so Slack treats it as a real notification — unlike a user-token self-DM, which Slack marks as already-read and never notifies. No new OAuth scopes.

### Changed

- `post_slack_message` and `schedule_slack_message` now hard-error (message not sent) when the target resolves to the user's own self-DM, directing the caller to `send_myself_a_note`. Closes a silent failure where self-DMs sent via the user token never produced a notification. The existing recipient-mismatch guard still takes precedence when an `intended_recipient` is supplied and differs from the actual partner.

## [0.1.5] - 2026-06-12

### Changed

- Surface files[] (id,name,mimetype,size) in get_slack_message_by_link and get_slack_thread_replies; wrap the attacker-controlled file name in an untrusted-content envelope across all file paths.

### Added

- `get_slack_message_by_link` and `get_slack_thread_replies` now surface
  `files[]` attachment metadata (`id`, `name`, `mimetype`, `size`) — the same
  projection `get_slack_channel_history` already returned — so the agent can see
  that a linked message or thread reply carries an attachment and download it
  with `download_slack_file` using `files[].id`. Both tool descriptions are
  updated accordingly. All three tools now share a single `mapSlackFiles()`
  projection helper. (Previously, the two natural "look at this Slack link/thread"
  tools dropped attachments entirely, so the agent could wrongly conclude a
  message had none.)

### Security

- The attacker-controlled file `name` field is now wrapped in an
  `<untrusted-content source="slack:file-name">…</untrusted-content>` envelope
  (AGENTS.md invariant #6), including in `get_slack_channel_history` where it was
  previously surfaced unwrapped. Routing all three tools through the shared
  `mapSlackFiles()` chokepoint makes the envelope impossible to forget on any one
  call site. The two `download_slack_file` error responses (file-too-large,
  no-download-url) that echoed `file.name` unwrapped now wrap it too, matching
  that tool's success path. Regression tests in `test/file-attachments.test.ts`.

## [0.1.4] - 2026-06-10

### Changed

- Use saved Slack tokens without OAuth client creds; fail loud when a rotating refresh needs absent creds; drop duplicate message field in post_slack_message (FOX-2595).

## [0.1.3] - 2026-05-20

### Security

- **slack-010** — `download_slack_file` no longer relies on Node's default
  `redirect: 'follow'` for the authenticated Slack-CDN download. The download
  helper now sets `redirect: 'manual'` and re-validates every redirect target
  via `assertSlackOwnedHttpsUrl()` before reissuing the request with the
  workspace bearer token. A 302 from a compromised Slack edge or attacker-
  influenced `url_private_download` to `attacker.example` would previously
  have leaked the bearer; it is now fail-closed (`SLACK_FILE_URL_UNTRUSTED`).
  Redirect chains longer than 5 hops are rejected. Regression tests in
  `test/file-download-redirect.test.ts`.

- **slack-001..007** — every Slack tool that returns external text now wraps
  that text in an `<untrusted-content source="…">…</untrusted-content>`
  envelope per AGENTS.md invariant #6. Covers `get_slack_channel_history`,
  `get_slack_thread_replies`, `search_slack_messages`,
  `search_slack_messages_to_me`, `get_slack_message_by_permalink`,
  `list_slack_channels` (topic/purpose), `get_slack_unread_messages`, and the
  content/name fields of `download_slack_file`. The wrapper escapes
  attacker-supplied close tags (`</untrusted-content>` → `<&#47;untrusted-content>`)
  to prevent envelope-breakout prompt injection. Regression tests in
  `test/untrusted-content.test.ts`.

  Both fixes close findings from the deep security review of the migrated
  Slack connector (audit run `mcp-servers-connectors-20260519`). All 120
  unit tests pass.

## [0.1.2] - 2026-05-19

### Security

- Bumped 4 transitive dependencies of `@modelcontextprotocol/sdk` to resolve `npm audit` findings (1 HIGH + 3 MODERATE → 0/0/0/0/0):
  - `fast-uri` 3.1.0 → 3.1.2 — fixes [GHSA-q3j6-qgpj-74h6](https://github.com/advisories/GHSA-q3j6-qgpj-74h6) (HIGH, path traversal via percent-encoded dot segments) and [GHSA-v39h-62p7-jpjc](https://github.com/advisories/GHSA-v39h-62p7-jpjc) (host confusion via percent-encoded authority delimiters), reached via `ajv`.
  - `hono` 4.12.16 → 4.12.19 — fixes [GHSA-qp7p-654g-cw7p](https://github.com/advisories/GHSA-qp7p-654g-cw7p) (CSS declaration injection in JSX SSR), [GHSA-hm8q-7f3q-5f36](https://github.com/advisories/GHSA-hm8q-7f3q-5f36) (improper `NumericDate` validation in JWT `verify()`), and [GHSA-p77w-8qqv-26rm](https://github.com/advisories/GHSA-p77w-8qqv-26rm) (cache middleware ignores `Vary: Authorization`/`Vary: Cookie`).
  - `ip-address` 10.1.0 → 10.2.0 — fixes [GHSA-v2v4-37r5-5v8g](https://github.com/advisories/GHSA-v2v4-37r5-5v8g) (XSS in `Address6` HTML-emitting methods), reached via `express-rate-limit`.
  - `express-rate-limit` 8.4.1 → 8.5.2 — pulls patched `ip-address`.

  All 106 unit tests pass and the slack connector does not exercise any of the vulnerable code paths (no JWT verification, no JSX SSR, no cache middleware, no HTML emission from `ip-address`); this is a hygiene fix for downstream consumers.

  Verified end-to-end with `npm run probe:live:gate` against a real Slack workspace: 9/9 probes green (tools/list, 5 read tools, post_slack_message + add_slack_reaction writes), p95 search latency 856 ms.

## [0.1.1] - 2026-05-14

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.1.0] — 2026-05-04

Initial public release. Outbound Slack MCP server: 23 tools across channels, messages, threads, reactions, users, files, and bookmarks. Designed for use as the OAuth-fronted Slack connector in MindstoneRebel and other MCP hosts that supply tokens via env-var injection or a per-workspace token file.

### Added

- 23 tools (McpServer + Zod schemas):
  - **Workspace:** `list_slack_workspaces`, `set_active_slack_workspace`
  - **Channels:** `list_slack_channels`, `get_slack_channel_info`, `join_slack_channel`
  - **Users:** `list_slack_users`, `get_slack_user_info`, `lookup_slack_user_by_email`
  - **Messages:** `post_slack_message`, `update_slack_message`, `delete_slack_message`, `get_slack_message_permalink`, `search_slack_messages`, `mark_slack_channel_read`, `schedule_slack_message`, `list_scheduled_slack_messages`, `delete_scheduled_slack_message`
  - **Threads:** `get_slack_thread`, `list_unread_slack_messages`
  - **Reactions:** `add_slack_reaction`, `remove_slack_reaction`
  - **Files:** `download_slack_file`, `upload_slack_file`
- Token loading from `<configPath>/<teamId>.json` (per-workspace) with atomic writes (mode 0600 + fsync) preserving rotated refresh tokens across restarts.
- Structured `auth_required` schema emitted on token failure so hosts can drive a re-authentication flow without parsing free-text errors.
- `SLACK_DISABLE_REFRESH=1` env gate for cloud-side consumers (preserves desktop as the single refresh authority and prevents refresh-burn races between processes).
- Startup banner with `auth_mode`, `version`, `team_id`, `config_path`, `refresh_disabled`, `token_source` for operational diagnosis.
- HTTPS allowlist on file-download URLs (only `slack.com` and subdomains) to prevent SSRF.
- Host-neutral strings throughout — no Mindstone-specific identifiers in user-facing tool descriptions or error messages.
- Live publish-gate harness (`npm run probe:live:gate`) that packs, extracts, `npm install`s, and probes the bin against a real Slack workspace including write probes (`post_slack_message` + `add_slack_reaction`).

### Security

- Pre-publish security review by 4 independent reviewers + 2 specialists. 1 CRITICAL + 10 HIGH findings + 12 MEDIUM addressed before tag-cut.
- 0/0/0/0/0 from `npm audit` at release tag.
- Tarball verified clean: 37 files, 48 kB packed / 192 kB unpacked. No source maps, no test fixtures, no `.tgz`, no `.env`/`.npmrc`, no source `.ts` files.
- Token file persistence uses `O_WRONLY | O_CREAT | O_EXCL`, 0600 permissions, fsync, then atomic rename to prevent partial writes and symlink races.
- Refresh paths classify Slack auth errors into 4 outcomes (`token_revoked`, `account_inactive`, `invalid_grant`, `transient`) so hosts can react appropriately without retrying unrecoverable failures.
- BigInt sanitization on all logged response payloads.

### Notes for hosts

- This package is **outbound-only**: the agent calls Slack APIs through these tools. Inbound Slack-event ingestion (webhooks, Events API) is the host's responsibility — the package does not parse webhooks, verify signing secrets, or expose any HTTP listener.
- Refresh authority is **single-process by design**. If multiple processes are likely to consume the same token file (e.g., a desktop host plus a cloud relay), set `SLACK_DISABLE_REFRESH=1` on every process except the one designated as authoritative.
- The package consumes a minimal `{botToken, userToken, botUserId, ...}` shape. Hosts that want to track richer per-workspace metadata (status, install timestamp, provision mode) should maintain that registry separately.

### Verified runtime parity

End-to-end probe against a real Slack workspace via the packed tarball (the `npx` install path):

- 7 read-only tool calls (tools/list, list_workspaces, list_channels, list_users, search.messages × 3) — all OK
- 2 write tool calls (post_slack_message, add_slack_reaction) — all OK
- search.messages latency: p50=565ms, p95=608ms (n=3) — well below the 60s default tool timeout
- Startup banner emits correctly with `auth_mode=host_injected token_source=disk refresh_disabled=false`
