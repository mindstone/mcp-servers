# @mindstone/mcp-server-google-workspace

[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1--MIT-blue.svg)](./LICENSE)

Google Workspace MCP server — Gmail, Calendar, Drive, Docs, Sheets, Slides, Contacts, Chat, Meet, Tasks, Forms, Comments, and account diagnostics.

*Multi-account Google Workspace MCP. Host-orchestrated OAuth (the connector neither runs a callback server nor mints OAuth URLs), atomic per-account credential writes, and a structured `auth_required` handoff so the host drives the sign-in flow rather than the server.*

## Status

- **Version:** [0.6.6](./CHANGELOG.md) · npm: not yet published
- **Auth:** OAuth (host-orchestrated) ([`GOOGLE_CLIENT_SECRET`](./server.json))
- **Tools:** [123](./src/tools/definitions/) (Gmail, Calendar, Drive, Docs, Sheets, Slides, Contacts, Chat, Meet, Tasks, Forms, Comments, Account)
- **Surface:** cloud-api
- **Machine-readable:** [`STATUS.json`](./STATUS.json)

This connector is based on [aaronsb/google-workspace-mcp](https://github.com/aaronsb/google-workspace-mcp) and credited under `package.json#attribution`.

## Tool errors

A failed tool call returns a JSON text body with four standard fields:

- `ok` is `false`.
- `error` comes first and describes what went wrong. Sheets formula refusals retain their detailed description, and Drive failures name Google Drive.
- `code` is a stable identifier from the list below.
- `resolution` explains what to do next, including checking whether the operation already ran before repeating it when the outcome is uncertain.

Existing diagnostics and recovery controls remain available, including `action_required`, `next_step`, `error_detail`, the sign-in handoff fields, Gmail's `not_executed` status and Sheets' `error_code`, `retry_with`, alternatives and formula cells. Failed Docs tab copies summarize the recovery steps and say that headers, footers and sub-tabs are always omitted. The error counts smart chips replaced by links and gives counts by omitted element kind when they fit. The complete verification report is in `detail`. Successful sign-in handoffs retain their existing format. Drive error results can omit the MCP `isError` flag, so consumers should also inspect `ok`.

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENTS` | Invalid arguments or unknown tool |
| `CALENDAR_CONFLICT` | An event changed during editing |
| `AUTH_REQUIRED`, `HOST_ORCHESTRATED_AUTH_REQUIRED` | Sign-in required |
| `GOOGLE_DAILY_LIMIT`, `GOOGLE_SHORT_WINDOW` | Daily limit or short-window quota reached |
| `GOOGLE_REFUSED`, `GOOGLE_NOT_FOUND`, `GOOGLE_TEMPORARY`, `REQUEST_FAILED` | Access refused, item missing, temporary problem, or other request failure |
| `reply_target_unverified`, `attachment_unverified` | Email send refused because reply target or attachment verification failed |
| `formula_overwrite_refused`, `formula_safety_unverifiable` | Formula overwrite refused or safety check could not complete |
| `DOCS_COPY_VERIFICATION_FAILED` | Tab copy verification failed; preserve the source until confirmed |

Account errors retain these connector-defined codes: `ACCOUNTS_LOAD_ERROR`, `ACCOUNTS_PARSE_ERROR`, `ACCOUNTS_READ_ERROR`, `ACCOUNTS_SAVE_ERROR`, `ACCOUNT_NOT_FOUND`, `AUTH_CODE_ERROR`, `AUTH_NOT_CONFIGURED`, `AUTH_NOT_READY`, `CONFIG_PATH_INVALID`, `CREDENTIAL_FILE_REFUSED`, `DUPLICATE_ACCOUNT`, `INVALID_EMAIL`, `MODULE_NOT_INITIALIZED`, `NO_ACCOUNTS`, `SANITIZED_SLUG_COLLISION`, `TEMPORARY_AUTH_ERROR`, `TOKEN_CORRUPT`, `TOKEN_DELETE_ERROR`, `TOKEN_LOAD_ERROR`, `TOKEN_PERMISSION_DENIED`, `TOKEN_REFRESH_ERROR`, `TOKEN_RENEWAL_FAILED`, `TOKEN_SAVE_ERROR`, `TOKEN_SCHEMA_UNSUPPORTED`, and `VALIDATION_ERROR`.

## Why this exists

When we ported this in early 2026, Google had not published a first-party MCP server for the Workspace surface. The community options at the time each got parts of the job right — Aaron Brown's [aaronsb/google-workspace-mcp](https://github.com/aaronsb/google-workspace-mcp), which we used as the starting point, covered the breadth of Workspace APIs but ran its own browser-callback server during OAuth, which our host application already does. We forked it so that the MCP host can own the entire OAuth flow (the connector returns a structured `auth_required` response instead of running a callback server or computing OAuth URLs), per-account token files are written atomically with restrictive permissions and symlink rejection, and the connector goes through our own security review before each release. Google's [Workspace MCP](https://github.com/googleworkspace/mcp) has since shipped; we continue to maintain this one because it integrates with our host's credential-file layout, host-orchestrated OAuth handoff, and recovery-guidance contract. This is now a hard fork maintained independently in this repository — we do not sync changes from the upstream project.

## Example interaction

> "Find the email thread Alice sent yesterday about Q3 planning and reply with 'thanks, will read tonight'."

Tools the host calls:
1. `search_workspace_emails` — searches Gmail for `from:alice@... subject:"Q3 planning" newer_than:1d`. Add `in:anywhere` to look in spam and trash too.
2. `send_workspace_email` — replies to the returned message ID (`reply_to_message_id`) with the supplied body.

Response (trimmed):

```json
{
  "thread": {
    "id": "1928a...",
    "subject": "Q3 planning",
    "from": "alice@example.com"
  },
  "reply": {
    "id": "1928b...",
    "labelIds": ["SENT"]
  }
}
```

The Gmail subject watch checks message metadata and returns the subject and sender when available.

## Requirements

- Node.js 20+ (`engines.node` is `>=18`, but the build and tests are exercised on 20 and 22)
- npm
- A host application that performs the Google OAuth flow and writes `accounts.json` plus per-account token files for the connector to read.

## Quick Start

### Install & build

```bash
cd <path-to-repo>/connectors/google-workspace
npm install
npm run build
```

### npx (once published)

```bash
npx -y @mindstone/mcp-server-google-workspace
```

### Local

```bash
node dist/index.js
```

## Configuration

**When Google says "slow down".** There is nothing to configure here. For reads (`GET`, `HEAD` and `OPTIONS`), short-window rate limits wait and retry the request; the total can be longer than a minute and a half when Google sends `Retry-After`, and each wait is capped at 64 seconds. Requests that already succeeded are not sent again. `POST` and `PATCH` are never replayed by the retry policy; `PUT` and `DELETE` keep the ordinary 429 retries but do not retry rate-limit 403s. Non-rate-limit permission errors and longer-window 403 quota responses keep their ordinary behavior; 429 responses give back-off advice, and some tools also include Google's error text. When the read retry loop ends, the error says so (`recoveryExhausted: true`); a host that retries failed calls itself can read that field and skip its own retry.

**Values you pass back stay exact.** Results mark text that comes from outside (email bodies, file names, event titles) as untrusted content, by wrapping it in an `<untrusted-content>` tag. Values meant to be passed back into another call are returned exactly as Google sent them: page tokens (which fetch the next page of results) and the IDs of messages, threads, files, events, calendars, Chat spaces and Meet records. You can pass them straight into the next call.

Gmail label names, colors and filter criteria are wrapped too. You can copy these values into the corresponding label or filter edits, and label names into the include or exclude lists in email search. Gmail label and filter IDs and their structured controls remain directly usable. Sheets write results wrap warning details, the range Google reports clearing, and the written cells as Google stored them (up to 60). When the preview leaves out written cells, the result asks for the missing cells to be read back in narrow ranges.

This server is designed to run alongside a host application that performs the Google OAuth flow on its own. The host writes credentials to disk; this server reads them.

### Required environment variables

| Variable | Description |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID. Without it the server starts unconfigured (see [Sign-in mode and status](#sign-in-mode-and-status)). |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret. Without it the server starts unconfigured. |
| `ACCOUNTS_PATH` | Path to `accounts.json` (host-written index of authenticated accounts). |
| `CREDENTIALS_PATH` | Directory containing per-account Google OAuth token files. |

### Optional environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `GOOGLE_WORKSPACE_REQUEST_TIMEOUT_MS` | `60000` | Outbound Google API request timeout in milliseconds (max `300000` = 5 min). |
| `LOG_MODE` | `normal` | `strict` sends every log line to stderr, keeping stdout for MCP messages only; use it for stdio hosts. In `normal` mode, informational lines go to stdout. |

`GOOGLE_WORKSPACE_DISABLE_REFRESH=1` may be injected by a host to make the connector return `auth_required` instead of refreshing tokens. It is intentionally not a user-facing setup variable.

### Authentication flow

`authenticate_workspace_account` returns a structured `auth_required` response:

```json
{
  "status": "auth_required",
  "user_action": { "id": "google.connect_account" },
  "agent_action": {
    "instruction": "Connect Google Workspace to continue. The user will be redirected to Google's sign-in."
  },
  "setupToolName": "authenticate_workspace_account"
}
```

The connector does not run a callback server and does not generate OAuth URLs. The MCP host computes the Google OAuth URL and handles the callback. Once the host has written the account's token file under `CREDENTIALS_PATH/` and an entry into `ACCOUNTS_PATH`, the next tool call succeeds.

### Sign-in mode and status

The server decides its sign-in mode once, at start-up, and logs it to stderr:

- **`bridge`**: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. The host signs in and writes the token files; the server reads them and uses the client to refresh them.
- **`unconfigured`**: either value is missing. The server still starts and lists its tools. `list_workspace_accounts` reports the mode, and every other tool returns an error result, `{"ok": false, "action_required": …, "next_step": …}`, whose `next_step` says to set the two values and restart, without calling Google.

`list_workspace_accounts` reports the server's state before the account list:

| Field | Meaning |
| --- | --- |
| `authMode` | `bridge` or `unconfigured`. |
| `connected` | `true` when the sign-in of the account this server serves is valid. That is the first account in `accounts.json`; tools refuse any other email, so a host with several accounts runs one server for each. |
| `capabilities` | `["read", "write"]` in `bridge` mode, `[]` when unconfigured. |
| `tokenSource` | `disk` when a token file was found for any account, otherwise `none`. |
| `action_required`, `next_step` | Present only when that account is not usable. `action_required` is `configure` (set the client values; this comes first, whatever the accounts show) or `authenticate` (connect the account). When the account has status `ERROR`, there is instead a `next_step` pointing to its `auth_status.reason`, which says its own fix. |

### Saved sign-in files

Token files under `CREDENTIALS_PATH` carry a `schemaVersion` (currently `1`). A file without one is read as version 1 and left as it is until the next save. If a later version of this server changes the format, it first copies an older file to `<file>.v<old>.bak` and then saves it in the new format. A file this server cannot read (from a newer version, damaged or unreadable) is not overwritten by a token refresh, including one that was already running when the file changed: the server checks the file just before saving and reports the problem instead. The check and the save are separate steps, so a host should still write the file atomically.

Each account's problem is reported separately, with its own fix: in `list_workspace_accounts` as that account's `auth_status` (`status: "ERROR"`, with the fix in `reason`), and in any other tool's result as `ok: false` with the fix in `next_step`. The codes below appear in the server's log, not in tool results:

| Log code | When | What to do |
| --- | --- | --- |
| (no error) | No token file yet | Connect the account. |
| `TOKEN_CORRUPT` | The file is not valid JSON, or its `schemaVersion` is not a whole number | Reconnect the account. The file is not deleted, because the host may be writing it. |
| `TOKEN_PERMISSION_DENIED` | The server may not read the file | Give the user running the server access to the file. |
| `TOKEN_SCHEMA_UNSUPPORTED` | The file is from a newer version | Update this server. |

Across Google services, a request rejected with HTTP 401 or OAuth `invalid_grant` gets one final token-renewal attempt when refresh is enabled. If renewal confirms sign-in is required, the connector returns the same `auth_required` response, including when service or handler errors wrap the original refusal. File-permission refusals, quota errors, and network failures keep their ordinary error responses.

## Host configuration examples

### Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "GoogleWorkspace": {
      "command": "npx",
      "args": ["-y", "@mindstone/mcp-server-google-workspace"],
      "env": {
        "GOOGLE_CLIENT_ID": "your-google-oauth-client-id",
        "GOOGLE_CLIENT_SECRET": "your-google-oauth-client-secret",
        "ACCOUNTS_PATH": "/absolute/path/to/accounts.json",
        "CREDENTIALS_PATH": "/absolute/path/to/credentials",
        "LOG_MODE": "strict"
      }
    }
  }
}
```

Until the host has written `${ACCOUNTS_PATH}` and the matching per-account token file under `${CREDENTIALS_PATH}/`, every tool call returns the structured `auth_required` response (see the Authentication flow above).

### Local development (no npm publish needed)

```json
{
  "mcpServers": {
    "GoogleWorkspace": {
      "command": "node",
      "args": ["<path-to-repo>/connectors/google-workspace/dist/index.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "your-google-oauth-client-id",
        "GOOGLE_CLIENT_SECRET": "your-google-oauth-client-secret",
        "ACCOUNTS_PATH": "/absolute/path/to/accounts.json",
        "CREDENTIALS_PATH": "/absolute/path/to/credentials",
        "LOG_MODE": "strict"
      }
    }
  }
}
```

### Live probe (opt-in)

`test/live.test.ts` runs only with `MCP_GOOGLE_WORKSPACE_LIVE_PROBE=1`, against a test account you are already signed in to (`MCP_GW_LIVE_ACCOUNT`, `MCP_GW_LIVE_INSTANCE_ROOT`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). It finds the scratch resources you create yourself by exact name: a Gmail label (`MCP_GW_LIVE_GMAIL_LABEL`, default `example-live-probe`), a calendar (`MCP_GW_LIVE_CALENDAR`, default `Example Live Probe`) and a Drive folder (`MCP_GW_LIVE_DRIVE_FOLDER`, default `Example Live Probe Scratch`). Its only writes are to put that label on the newest unread email and take it off again, and to create and delete one event on that calendar; each is skipped when its label or calendar is not found. It uses the same label name for the label lookup and its Gmail searches. The Drive folder is only read: the probe looks there first for a Doc, Sheet and Slides file to read, then elsewhere in the account.

## Tools (123)

The full list lives under [`src/tools/definitions/`](./src/tools/definitions/) and is also surfaced in [`tools-inventory.json`](./tools-inventory.json). Grouped by domain:

| Domain | Tools | Notes |
| --- | --- | --- |
| Gmail | 22 | Email search/thread/send/compose, drafts, labels, label filters, attachments, archive/trash/read-state helpers, settings, vacation responder, and send-as aliases/signatures. |
| Calendar | 9 | Current time, free-slot lookup, calendar/event listing, event creation, updates, responses, and deletion. Getting one event by ID returns `deleted: true` if it was deleted or cancelled. |
| Drive | 15 | List/search/upload/download/copy/move/trash/untrash files, folders, permissions, revisions, shared-drive discovery, and activity queries (what changed, when, by whom). |
| Docs | 13 | Read, create, append, replace, find/replace (whole doc or one tab), insert text at an anchor, tab tree, add/rename/move/delete tabs, copy a tab's content into another tab, and batch updates. Read, append, replace and find/replace can target one tab (`tab_id`); reads can also cover every tab (`all_tabs`). |
| Sheets | 17 | Read/write ranges, create spreadsheets, sheet management (add, duplicate, rename, reorder, delete), insert rows or columns formatted like their neighbours, batch operations, find/replace, and formatting. |
| Slides | 7 | Read, create, list/get slides, batch update, thumbnails, and ID extraction. |
| Labels | 12 | Gmail label CRUD and filter rules. |
| Contacts | 4 | List, search, create, and update contacts. |
| Chat | 3 | List spaces, list messages in a space, and send text messages. |
| Meet | 3 | List conference records, list transcripts, and read transcript entries (speaker + text). |
| Comments | 5 | List/create/reply/resolve/delete Drive comments. |
| Account | 3 | List, authenticate, and remove workspace accounts. |
| Tasks | 6 | List task lists, and list/create/update/complete/delete tasks. |
| Forms | 4 | Read Google Forms and their responses. Full Google Drive access (`drive`) covers both. With only `drive.readonly`, this server can read neither the form nor its responses. |

### Gmail message dates

Email search and thread reads report Gmail's own receipt time as `receivedAt`
in ISO 8601 UTC. It comes from the first `Received` header and is omitted when
Gmail recorded no readable receipt time. The `date` field comes from the
sender's `Date` header.

### Gmail subject watch

`search_workspace_emails` offers a watch for received mail, including mail filed
by a filter. Each check reads up to 25 recent messages and compares their
subjects with the text you enter, including partial words and quotes. The watch
reads message metadata only and includes label IDs when Gmail returns them.
The `INBOX` label identifies an Inbox message.

### Send a reply in a verified Gmail thread

Check the selected connector's live `tools/list` response for `send_workspace_email`.
Use verified replies only if its `inputSchema.properties.expected_thread_id`
is a string property. Send the Gmail thread ID as `expected_thread_id`, the Gmail
message ID of its parent as `reply_to_message_id`, and the matching reply subject.
If the property is absent, skip the verified send.

The connector checks the parent ID, thread ID, subject, and the threading headers
the reply sends (In-Reply-To and the References it keeps) in the sender's mailbox before sending. If it cannot verify the reply, it returns
`isError: true` with `status: "not_executed"` and
`code: "reply_target_unverified"` in `structuredContent`. A successful send still
returns Gmail's `messageId` and `threadId`. Check the thread ID against the
requested one before confirming delivery.

Omitting `expected_thread_id` keeps ordinary send behavior, including the
`reply_threading_degraded` warning when a reply goes out as a new email.

### Place an image in a Gmail message or draft

Set `is_html: true`, add `content_id: "chart"` to a PNG, JPEG, GIF, or WebP attachment, and put `<img src="cid:chart" alt="Quarterly sales">` where the image belongs in `body`. With `manage_workspace_draft`, put these fields inside `data`. An update replaces the whole draft, so include any inline images you want to keep. A `cid:` reference that matches no `content_id` in the call is kept as written, so an email that quotes a picture can still be sent. That picture shows only if the message also holds its file.

### Verify an outgoing attachment

Before offering a verified send, check that the selected connector's live
`tools/list` schema for `send_workspace_email` declares
`inputSchema.properties.attachments.items.properties.expected_sha256` as a
string property. If support is missing or unknown, skip the verified send.
An older connector can ignore the extra argument and send the email anyway.

For each file to verify, supply its authorized `path`, its exact resolved
basename as `name`, and the 64 hexadecimal digits of its SHA-256 digest as
`expected_sha256`. Leave out `content`, including empty inline content.
The connector checks the bytes it uses to build the email. If verification
fails, it returns `isError: true` with `status: "not_executed"` and
`code: "attachment_unverified"` in `structuredContent`. Ordinary attachment
calls can omit `expected_sha256`.

### Refused attachments

When an ordinary draft or send names an attachment that is missing, over 25 MB
or not allowed, the connector stops before it contacts Gmail. The result has
`refused: true`, `nothingChanged: true` and `refusedArguments: ["attachments"]`,
with the reason in `error`. Correct the attachment and make the same call again.

### Compose send status

Compose results declare the exact Send action in `_meta.ui.send`. When the host attributes a sent draft, an unchanged card shows "Sent by your assistant". If you edited it, the card says "Your assistant sent the original version" and keeps your edits and Send available.

In hosts that remember send status, sending an email closes its other compose copies. Reloaded cards show "Email sent" with the send time and hide Reopen because they do not have the sent contents. The copy used to send keeps its posted contents in a read-only sent view, including when confirmation follows a lost reply. After an error or block reply, a later sent status from another copy shows only the sent bar, without this copy's contents. While a send is in progress, other copies show “Sending…” with Send, Retry, Cancel and Save draft (where available) disabled. Replies to this copy’s own requests keep those controls locked until the other send ends. If the send ends without a confirmed outcome, those copies return to editing and keep any earlier uncertainty. A copy waiting for its own Send reply keeps its sending view. Sent views stay read-only, and uncertainty remains until a send is confirmed. After an error or missing confirmation, check whether the email was sent before using Retry; the notice stays visible while editing and returns on Reopen. Collapsing the card does not resolve that uncertainty. Policy-block explanations stay visible while editing with Send disabled. Cancel says "Nothing sent" only when no send may have gone through, including a `not-dispatched` failure before the request left the device.

When sending is blocked by your settings, your organization or security policy, the card hides Retry and keeps Cancel. If the server is stopped, Retry remains available.

Send requests declare `_meta: { 'mcp-app/cardOutcome': 'sent' }` to supporting hosts. When your own setting blocks sending, Retry stays unavailable; the Gmail fallback depends on the structured `user-disabled` reason. Draft saves do not declare a send outcome; Cancel after a draft-save timeout says "Nothing sent" unless an earlier send remains uncertain.

### Sheets read limits

`read_workspace_spreadsheet_values` accepts `max_rows` and `max_cols` to keep the first rows and columns of a values read, including `value_view: "shaped"` and `return_json: true`. They refer to sheet rows and columns even with `major_dimension: "COLUMNS"`. Omitted limits leave that dimension unchanged. A truncated result reports `truncated: true` in JSON or a truncation notice in text.

Anchor envelopes keep their first/last windows, summary and continuation token unchanged. Limits apply when reading a continuation page, but truncation creates no new token and does not advance the original token. To retrieve omitted cells, re-read an explicit range or repeat the token read with larger limits (or without limits).

An anchor read returns its `continuationToken` at `anchorValues.continuationToken` for a whole spreadsheet, and at `anchor.continuationToken` in each range's entry of a batch read. Pass it back exactly as given, as the read tool's `continuation_token` argument.

### Calendar attachments

Event attachments are returned as Drive references: the file's `fileId` and its link, each when Google provides it. When an attachment has a `fileId`, open it with `download_drive_file`, passing that ID. When creating an event, each attachment is either an existing Drive file (`driveFileId`, the same Drive ID a read returns as `fileId`) or `content`, a base64-encoded string, which is uploaded to your Drive first. Editing an event (`manage_workspace_calendar_event` with `update_time`) takes attachments in the same forms and adds them to the ones the event already has. If any attachment fails, the event is not created or changed; files already uploaded for it stay in your Drive.

### Calendar guests

When editing an event (`manage_workspace_calendar_event` with `update_time`), `attendees` without `expected_etag` only adds guests: the request keeps every guest row the event read returned, replies included, and an address already on the event is not invited twice. To replace the guest list, which is how a guest is removed, read the event (`get_workspace_calendar_event` returns its `etag`) and pass the whole new guest list with `expected_etag` set to that etag; if the event changed since, nothing is changed. Guests given with other changes (a new time or title, say) are acted on too: before this release such an edit changed the other fields and ignored its guests.

The reply's `guests` field gives the `mode` used (`add` or `replace`) and a `result` that reports only what Google's reply to the write confirms. `added` means the reply lists every new guest. `replaced` means the reply's guest list is complete and has exactly the guests written. `not_confirmed` means Google accepted the edit but its reply leaves it uncertain whether the new guests are on the event or the list was replaced, even when some new guests are listed; the note says so, and the connector makes no additional request to confirm the guest outcome (a change to a repeating event's time or repeat rule can still put back changes made to single occurrences afterwards, as it does without guests). Separately, `confirmed` names the newly invited guests the reply lists and `notConfirmed` those it does not. Neither result says whether invitation emails were delivered. Without `expected_etag`, if every guest given was already invited, nothing is changed for the guests: a guest-only edit is refused, and an edit with other changes makes them and reports `guests.result: "unchanged"`. When the event read returns an incomplete guest list or no version for the event, an edit with guests is refused as a whole before Calendar writes: none of its changes are made. Guest rows are sent back as Google returned them; this connector does not check how Google treats the fields it manages itself, or replies held on other guests' calendars.

With a file to upload, the event is checked before the upload: a missing, cancelled or changed event, a guest list that cannot be written, or a first `new_times` entry that is not a real date-time (RFC 3339, with an offset or a local time with `timeZone`) or all-day date (`YYYY-MM-DD`) is refused with nothing uploaded. Rules only Google applies, such as a known time zone or an end after the start, are checked by Google after the upload; if it refuses, the reply names each file left in Drive by its `driveFileId`, as above. If the event changes while a file uploads, a guest edit is refused and the reply names each file already uploaded by its `driveFileId`, so the next attempt attaches it rather than uploading it again.

`respond_to_workspace_calendar_event` takes only the invitation answers `accept`, `decline`, `tentative` and `propose_new_time`.

Accepting, declining or replying tentatively uses the invitation on the selected calendar and requires Google to identify you as an attendee. The reply is sent only against the event version the connector read. When Google returns an incomplete guest list, the connector updates just your reply once it can verify that the invitation is your copy. If your attendee entry is missing, for example on an invitation sent to a group, open the invitation on your primary calendar in Google Calendar and reply there. If Google cannot confirm your reply after the request, check the invitation before replying again.

### Shared drives

All Drive file, permission, and comment tools work on shared-drive files (the `files.*` and `permissions.*` calls pass `supportsAllDrives`; the Comments API addresses files by ID and defines no such flag). Listing and search default to the user's own corpus plus files shared with them, so shared-drive content the user has access to but has never opened may not surface by default. To work with shared drives explicitly:

- **Discover drives:** `list_shared_drives` returns the shared drives the account can access (id, name, creation time).
- **Target one drive:** pass `options.driveId` to `list_drive_files` / `search_drive_files`. The connector forces `corpora: 'drive'` whenever `driveId` is set (the Drive API rejects any other pairing), overriding a caller-supplied `corpora`.
- **Search everything:** pass `options.corpora: 'allDrives'` (no `driveId`) to search across My Drive and all shared drives in one query. Google recommends this only for targeted searches; prefer a specific `driveId` for browsing.

Known Drive API limitations for shared-drive files (not fixable in this connector):

- Files native to a shared drive have no `owners[]` — ownership belongs to the drive itself. Use `lastModifyingUser` and `createdTime` as proxies when attributing files.
- The Revisions API does not support shared-drive files, so `list_file_revisions` / `download_file_revision` only work for My Drive files.

### Docs formatting

`create_workspace_document`, `replace_workspace_document` and `append_to_workspace_document` write markdown as Docs formatting: headings, bulleted and numbered lists (nested by indent), quotes, code, bold, italic, strikethrough and web or mail links. Tables and images stay as their markdown text, and web addresses and file paths are written exactly as given. Each new paragraph starts as plain body text, without the heading, list or character style of the text before it. An append's first line continues the document's last paragraph and keeps its style, unless it is a heading, list item, quote or code, which starts a new paragraph; start the text with a newline to begin a new paragraph. `insert_workspace_document_text` writes plain text.

### Docs tabs

A Google Doc can hold many tabs, nested up to a few levels deep. Every tab has a tab id such as `t.abc123`; `list_workspace_document_tabs` shows the whole tree with each tab's id, parent and position. A Docs link containing `?tab=t.xxxx` points at one tab, and `t.xxxx` is its tab id.

**Without `tab_id`:**

- `read_workspace_document` returns the first tab and, on a document with several tabs, adds a line saying how many there are. Pass `tab_id` to read one tab, or `all_tabs: true` to read every tab under `## Tab:` headings with one shared `max_chars` budget (tabs that don't fit are listed by id).
- `append_to_workspace_document`, `replace_workspace_document` and `insert_workspace_document_text` act on the first tab. A tool call never inherits the tab an earlier call used, so pass `tab_id` on every call that should act on another tab.
- `find_and_replace_workspace_document` replaces in **every** tab. Pass `tab_id` to limit it to one tab (its sub-tabs are separate tabs and are not included).

`tab_id: "default"` means the first top-level tab for reads, edits, the anchored insert, `parent_tab_id` when adding a tab, and the copy source. Tools that delete, rename, move or overwrite a tab need a real tab id and refuse `"default"`.

**Managing tabs:** `add_workspace_document_tab`, `update_workspace_document_tab` (rename, reorder, or nest under another tab; the API can't move a sub-tab back to the top level) and `delete_workspace_document_tab`.

- Tab titles must be unique across the whole document, sub-tabs included; a clash is refused before anything changes.
- `position` is 0-based among the tab's siblings (0 = first) and means where the tab ends up after the move. The numbers in list outputs start at 1. Results report the position the document actually shows.
- Deleting a tab deletes all its sub-tabs with it. A tab that has sub-tabs is refused unless `delete_sub_tabs: true` is passed.

**Inserting text at an anchor:** `insert_workspace_document_text` adds plain text to one tab without rewriting it. `anchor_text` must appear exactly once in the tab, inside one paragraph. `position` is `after` (default) or `before` the anchor, or `next_paragraph_start`: the start of the paragraph after the anchor's, which is how to fill an empty bullet under a heading. Anchor on the line directly above that slot; the paragraph there must be empty unless `expect_empty_paragraph: false` is passed. Newlines start new paragraphs that keep the paragraph's heading or bullet formatting; the inserted text itself is plain (no bold or links picked up from its neighbours).

**Copying a tab:** `copy_workspace_document_tab` copies one tab's content into another tab of the same document.

- Copied: text, heading and paragraph styles, character styles and links, bullets and numbering (mapped to Google Docs' preset list styles), tables (cell text, column widths, cell styles), page breaks and smart chips. A smart chip linking to a file you can't open becomes a titled link; people and date chips become their text. The result lists both.
- Not copied: headers and footers, sub-tabs, images and other special elements (listed under "Not copied"; inline ones also leave a visible `[placeholder]`), and table cell merges (cells are copied unmerged; a table whose merged cells can't be copied is refused before anything is written).
- Not copied faithfully: links to headings inside the copied tab still point at the original tab's headings, so after a reset they no longer resolve.
- Which target: to archive or duplicate a tab, use `new_tab_title`. To reset a tab in place from a template tab (keeping its id, position and sub-tabs), use `target_tab_id`, which clears that tab first. Never delete a tab in order to replace it: deleting also deletes its sub-tabs.
- The verification report compares text, heading types, paragraph formatting, bullets, list grouping and table shapes with the source. Before deleting or resetting the source, check both `Verification: passed` and the omissions listed under `Not copied`. Verification can pass while a floating image was left out.
- The copy is not atomic. If it stops part-way, the connector tries to delete a new tab again and the result says whether that worked (if not, it names the tab to delete); an existing target may be left cleared or partly written (the document's version history can restore it). If it completes but verification finds differences, the copy is kept for checking. Any previous content in an existing target was replaced and can be restored from version history. The short error includes the first few difference locations when they fit. See `detail` for the full verification report and omission counts. Long tabs can take 10-60 seconds.

**Example: a weekly archive-and-reset** of a fictional "Acme weekly sync" doc that has a live tab and a Template tab. The business rules (the next meeting date, which lines to keep) are the caller's:

1. `list_workspace_document_tabs` to get the live and Template tab ids, then read the live tab with `tab_id: <live tab id>`. Note the date line and the out-of-office lines to keep **before** anything changes.
2. `copy_workspace_document_tab` with `source_tab_id: <live tab id>`, `new_tab_title: "2031-10-13"`, `new_tab_parent_id: <live tab id>` and `new_tab_position: 0`, archiving it as its first sub-tab.
3. Stop unless the result says `Verification: passed` and its `Not copied` line lists nothing the archive can't do without.
4. `copy_workspace_document_tab` with `source_tab_id: <Template tab id>`, and `target_tab_id: <live tab id>`, resetting the live tab in place.
5. `find_and_replace_workspace_document` the date placeholder **with `tab_id: <live tab id>`** (without it the Template's placeholder changes too), and check the result says `Replaced 1`.
6. `insert_workspace_document_text` the kept out-of-office lines **with `tab_id: <live tab id>`** (without it the text goes into the first tab, which may be the Template) and `position: "next_paragraph_start"`, anchored on the line directly above the empty bullet.

### Vacation responder

`update_workspace_vacation_responder` merges with the existing settings (the Gmail API otherwise replaces the whole resource): omitted subject/body are kept, an existing HTML body stays HTML, and a pending scheduled end is preserved when `end_time` is omitted. To remove a scheduled end and make the auto-reply open-ended, pass `clear_end_time: true` (mutually exclusive with `end_time`). An already-past end is never carried into a re-enable.

## Security notes

- Token and account writes use temp-file plus rename, restrictive permissions, fsync, and symlink rejection.
- Token refresh can be disabled by the host so a single authority owns refresh-token rotation (`GOOGLE_WORKSPACE_DISABLE_REFRESH=1`).
- User-recoverable failures return host-neutral recovery guidance with `action_required` and `next_step` fields. For a Google failure, `action_required` is the connector's own summary (what happened, HTTP status, Google's reason code and what to do next); Google's error text, which can quote document content, is returned only in `error_detail`, inside one `<untrusted-content>` envelope.
- The bundled callback server was removed; OAuth URLs and callback handling stay with the MCP host.
- Attachment filenames are sanitised to prevent path traversal via crafted `upload_workspace_attachment` filename arguments.
- `<untrusted-content>` envelopes cover Contacts, Calendar, Comments, Forms, Tasks, and JSON-return paths.
- Chat space, contact, Meet conference record and transcript, and Slides presentation IDs must be plain IDs (letters, digits, `-` and `_`); Slides tools also take a presentation URL. A malformed ID is refused with an invalid-parameter error before anything is sent to Google.

## Licence

[FSL-1.1-MIT](./LICENSE) — Functional Source License, Version 1.1, with MIT future licence. The software converts to MIT licence on 2030-04-08.

### Host-authorized local inputs

`files/readModes` version 1 is an experimental extension used by these connectors,
not part of the MCP standard. A compatible host (the app running the connector)
decides which input files a tool call may read. The connector opens only the
host-approved physical path, after resolving symlinks. The host supplies this
permission information with each call; it is not a tool argument you need to set.
Missing or invalid permission information, or a file absent from the approved
list, stops the read.

Clients that do not negotiate this extension keep the connector's existing
standalone file restrictions. This extension changes input-read permissions;
existing output destinations, upload formats, size limits and file checks apply.

### Optional host renewal coordination

A host that coordinates credentials across processes may set
`GOOGLE_WORKSPACE_RENEWAL_COORDINATOR_STATE` to a regular JSON state file containing
`{"port": 12345, "token": "host-generated-bearer-token"}`. The connector sends authenticated
POST requests to `http://127.0.0.1:<port>/credentials/renewal`, asking `beforeRefresh` for
admission and reporting `publishRefresh` afterwards. This covers explicit refreshes and
Google's automatic refresh during API calls. Standalone hosts leave the setting unset;
refresh then works as before. `GOOGLE_WORKSPACE_DISABLE_REFRESH` still takes precedence.

The grant identity is `{provider: "google-workspace", relativePath}`. For
`CREDENTIALS_PATH=<provider-folder>/<instance>/credentials`, the relative path is
`<instance>/credentials/<sanitised-email>.token.json`; for a direct
`<google-workspace-mcp>/credentials` folder it is `credentials/<sanitised-email>.token.json`.
The host must use that same storage identity. Token files must first be loaded through
the account token manager before an OAuth client can refresh them in coordinated mode.

A configured coordinator that cannot be reached makes renewal wait. An access token that
is still usable may serve the request; otherwise the connector returns a temporary error,
without asking the person to reconnect or renewing independently. A `legacy` answer keeps
the ordinary provider refresh. Pending outcomes are published before another attempt;
operation IDs and pending publications are retained for the life of the connector process.
