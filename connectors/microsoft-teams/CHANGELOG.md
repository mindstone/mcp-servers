# Changelog

All notable changes to this connector will be documented in this file.

## [Unreleased]

## [0.4.0] - 2026-12-03

### Changed

- Removes reply_to_message, which never worked because Teams chats have no threaded replies; adds optional host renewal coordination through the shared Microsoft library.

### Added

- Optional host renewal coordination through `MICROSOFT_RENEWAL_COORDINATOR_STATE` (requires the coordinated-renewal shared library release).

### Changed

- `send_chat_message`, `compose_chat_message` and `list_chat_messages` now say that Teams chats have no threaded replies, so when asked to reply to a specific chat message the assistant sends a new message and tells the user so.

### Removed

- `reply_to_message`, which tried to reply in chats through a route Microsoft Graph doesn't have and failed every time. Teams chats have no threaded replies; send a new message with `send_chat_message` or `compose_chat_message`. Channel replies (`reply_to_channel_message`) are unchanged.

## [0.3.5] - 2026-11-22

### Changed

- Fix connection and sign-in logs showing your full email (now masked; error text and file paths may still show it), and draft Cancel saying 'Nothing sent' after your assistant sent the original

## [0.3.4] - 2026-11-21

### Changed

- Compose card declares its send so the host can mark a card sent when the assistant sends that same draft; request targets stay single path segments; send tools describe audience and reversibility

### Changed

- The descriptions of the tools that send messages, create chats or set presence now say plainly that the message goes out straight away and who sees it. These externally visible actions are marked `destructiveHint: true`.

### Security

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- Chat, team, channel and message IDs are now checked and percent-encoded before they go into a Microsoft Graph address; an ID containing `?`, `#`, `%`, `\` or a `.`/`..` segment is refused, while user IDs also refuse `/`, `?`, `%`, `\`, control characters and `.`/`..` segments (guest principal names may contain `#`). `find_user` search text is encoded so it cannot add query parameters.

## [0.3.3] - 2026-11-06

### Changed

- Compose cards keep the send warning and the failure reason on screen, and Retry sends again when a send is uncertain.

### Fixed

- Compose cards keep failed-send and blocked-send reasons visible when a message is uncertain.

## [0.3.2] - 2026-11-03

### Changed

- Cards keep their send state in every copy and after a restart; a blocked send says why without a Retry that can't work.

### Fixed

- Compose cards hide Retry when sending is blocked by your settings, your organization or security policy. Cancel stays available; a stopped server still offers Retry.
- Send requests declare the host-neutral `_meta: { 'mcp-app/cardOutcome': 'sent' }` outcome.
- Compose cards keep their sent status across copies and reloads in supporting hosts. Reloaded cards show the send time without the sent contents. The sender keeps its posted contents even if confirmation arrives after a lost reply; malformed host timestamps omit the date.
- After an unconfirmed send, the check-before-resending notice stays visible while editing and returns on Reopen. Cancel keeps the same reminder. Calls blocked before sending, including `not-dispatched` failures, still say "Nothing sent" unless an earlier attempt may have gone through.

### Changed

- The compose form's wording no longer names a particular host app: the lost-reply notice now starts "No confirmation came back in time…".

## [0.3.1] - 2026-08-10

### Changed

- Re-sync the vendored envelope helper with the hardened canonical: attribute-bearing close tags and spoofed open tags escaped.

### Fixed

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical hardened reference: attribute-bearing close-tag variants (`</untrusted-content foo>`) and spoofed open tags inside wrapped content are now escaped, closing an envelope-breakout gap an LLM parser could read as an envelope boundary.

## [0.3.0] - 2026-08-07

### Changed

- Microsoft Teams connector: canonical result envelopes, untrusted-content fencing, and hardening sync; expanded messaging/channel actions.

### Security

- Envelope Microsoft Graph error text in `<untrusted-content>` before returning it to the model, so vendor-controlled error bodies cannot inject instructions into the conversation.
- Scope pre-checks now fail closed: when the stored token cannot be loaded or parsed, permission-gated tools return explicit reconnect guidance instead of silently skipping the check and proceeding to Graph.
- Tools that change external state (`send_chat_message`, `reply_to_message`, `create_chat`, `send_channel_message`, `reply_to_channel_message`, `set_presence`) now declare `destructiveHint: true` so hosts can gate or confirm them.
- Structural Graph fields (message/chat/team/channel/user IDs, content types, timestamps, presence states, chat types, channel membership types, member roles) are validated against safe formats; values carrying envelope-breakout or markup characters fail closed instead of reaching model-visible output. This now also covers the pre-existing `list_chats`, `get_chat`, `list_teams`, `list_channels`, and `send_chat_message` response paths, not only the newly added tools.
- Re-synced the vendored untrusted-content helper with the canonical reference implementation (all-whitespace close-tag variants, plus the unwrap helpers).

### Fixed

- Corrected the 0.1.0 changelog entry below, which claimed "search" and "replies" tools that never actually shipped (message search and threaded replies only arrive in this release, as `search_messages` / `reply_to_message` / `reply_to_channel_message`).
- `set_presence` rejects out-of-range or fractional `durationMinutes` instead of silently clamping/rounding them into a different duration.
- `find_user` name searches and `list_channel_messages` now report `hasMore` (from Graph's `@odata.nextLink`) so truncated results are no longer indistinguishable from complete ones.

### Added

- `get_user_presence` (a colleague's availability; requires `Presence.Read.All`) and `set_presence` (set your own status via `setUserPreferredPresence`, with an optional duration; requires `Presence.ReadWrite`).
- `reply_to_message` — threaded replies to a specific chat message.
- `search_messages` — keyword search across chat and channel messages via the Graph `/search/query` `chatMessage` entity (works with the already-granted `Chat.Read` permission).
- `find_user` (resolve colleagues by display name or email; requires `User.ReadBasic.All`) and `create_chat` (start a 1:1 or group chat by member email/user ID, returning the chat ID for use with `send_chat_message`) — together they enable "message a colleague" flows that previously required an existing chat ID.
- Channel messaging tools: `list_channel_messages`, `send_channel_message`, and `reply_to_channel_message`. Channel reads require the `ChannelMessage.Read.All` Graph permission and sends `ChannelMessage.Send`; when the connected account's token lacks the scope, the tools return actionable reconnect guidance (naming the missing permission and the likely admin-consent step) instead of a raw Graph 403.

## [0.2.0] - 2026-07-30

### Changed

- Add compose_chat_message interactive compose view (MCP App); send_chat_message input schema is now strict (unknown keys rejected)

## [0.1.2] - 2026-07-03

### Changed

- Envelope external Microsoft 365 content in <untrusted-content> before returning to the model; float microsoft-shared to ^0.1.0 (0.1.1).

## [0.1.1] - 2026-05-19

### Documentation

- Rewrote `README.md` to follow the structure in [`docs/CONNECTOR_README_GUIDE.md`](../../docs/CONNECTOR_README_GUIDE.md): added npm-version and licence badges, an italic positioning line, the `## Status` block with hyperlinked evidence and `Hosts tested` / `Machine-readable` rows, a `## Why this exists` section, an `## Example interaction` block, `## Requirements`, `## Quick Start` (three blocks), `## Configuration` (required + optional env-var tables), `## Host configuration examples` (Claude Desktop / Cursor and local development), the `(7)` tool count in the `## Tools` heading, and a `## Security notes` section.
- Added the connector to the table in the repo-root `README.md`.

## [0.1.0] - 2026-05-19

### Added

- Initial Microsoft 365 Teams MCP server with seven tools covering chats, messages, teams, channels, sends, and presence. (Corrected after release: the original entry also claimed search and reply tools, which did not exist until later.)
