# Changelog

All notable changes to this project will be documented in this file.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Ordinary draft and send requests now refuse a missing, oversized or disallowed attachment before contacting Gmail. The result gives the reason and uses the file's actual size for the 25 MB check.

## [0.6.6] - 2027-01-02

### Changed

- Lists and searches that were cut short now say so and give a page token to continue.

### Fixed

- Calendar events, Drive files, shared drives, file revisions and forms say when there are more and accept a page token to continue. Before, a cut list could read as complete.
- Calendar paging no longer skips events when Google returns short pages.
- `list_workspace_drafts` accepts `page_token`, and `list_task_lists` returns every list.
- A full contact search says that more contacts may match.
- Empty pages of comments, tasks and form responses still show their page token.
- Drive file lists say when Google did not search every drive.
- Gmail results in JSON end with the next-page token, so a shortened view still shows it.

## [0.6.5] - 2027-01-01

### Changed

- Gmail subject watches include message labels so automations can identify Inbox mail.

### Fixed

- Gmail subject watches include message labels so automations can identify Inbox mail.

## [0.6.4] - 2026-12-30

### Changed

- Read Google Forms and responses with existing full Drive access. Include the sender in Gmail subject watches when available.

### Fixed

- Gmail subject watches include the sender when Gmail provides it.

## [0.6.3] - 2026-12-29

### Changed

- Include the Gmail arrival time in search and thread results when the first Received header has a readable timestamp.

### Added

- Gmail search and thread reads include `receivedAt` from Gmail's first `Received` header when available.

## [0.6.2] - 2026-12-24

### Changed

- Gmail search can now watch for new received mail, so an automation can start when a matching email arrives without asking a model to check.

### Added

- Gmail search offers a received-mail watch with literal subject matching and metadata-only checks.

## [0.6.1] - 2026-12-23

### Changed

- Gmail searches now say when an empty page has more results to come and follow the next page token, and email previews read as plain text.

### Changed

- The description of `get_workspace_calendar_event` now lists the `deleted` field it returns for a deleted or cancelled event.

### Fixed

- A Gmail search with `search.includeSpam` sent as the text `"false"` no longer adds spam and trash.
- When Gmail returns an empty page with more results to come, a search now says so and gives the next page token, instead of reporting that nothing more exists.
- A Gmail search now reads `options.page_token`, which the tool describes but ignored, so a caller using it moves on to the next page.
- Gmail email previews read as plain text: an apostrophe or ampersand no longer arrives as `&#39;` or `&amp;`.

## [0.6.0] - 2026-12-21

### Changed

- Standard MCP server with schema-checked tools, safer Calendar guest edits, Gmail inline images, and per-account sign-in renewal

### Added

- Place inline images inside HTML email bodies when sending or saving drafts.

### Changed

- Tools now register through McpServer with Zod input checks, preserving their published definitions, accepted arguments and existing error messages.

### Security

- The installed package now depends on Zod 4.6.7 or later, which fixes GHSA-mrhx-c7xc-m3w5 (memory use while checking oversized collections); earlier releases installed Zod 3. The move to Zod 4 by itself leaves which tool arguments are accepted or refused, and their messages, unchanged, except that a new event time whose offset does not exist (such as `+24:00`) is now refused. The Calendar changes since 0.5.14 are listed under Fixed.
- Checking a tool call's arguments, and the file-read details a host sends with a request, no longer builds a list of every problem: a list of reads or other items stops being checked at its first bad item, so a long list of bad items is refused at once rather than exhausting memory (GHSA-mrhx-c7xc-m3w5). The refusal is the tool's usual invalid-arguments error, whatever the number of problems: there is no separate "too many problems" refusal or problem count. Large valid calls, such as big Sheets writes, are unaffected.

### Removed

- The installed package no longer includes the developer setup and health-check scripts (`dist/scripts/`); the server itself (`mcp-server-google-workspace`) is unchanged.

### Added

- Tool errors put the description first, followed by `ok`, `code` and `resolution`. Sheets formula refusals keep the detailed warning, and Drive failures name Google Drive. Failed Docs tab copies say when they replaced a tab's previous content, give recovery steps, and report that headers, footers and sub-tabs are always omitted. The error counts smart chips replaced by links and includes counts by omitted element kind and the first few difference locations when they fit.

- The server now starts without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. It lists its tools, logs its sign-in mode at start-up, and every tool except `list_workspace_accounts` returns the steps to configure it instead of failing to start.
- `list_workspace_accounts` now reports `authMode`, `connected`, `capabilities` and `tokenSource`, plus `action_required` and `next_step` when the server must be configured or its account connected. These describe the account this server serves, the first in `accounts.json`. When that account's problem needs a different fix, `next_step` points to its reason instead of asking to reconnect. `configure` comes first whatever the accounts show.
- Saved sign-in files now record a `schemaVersion`. Files without one still load; a file written by a newer version is left untouched and the server asks to be updated. A `schemaVersion` that is not a whole number counts as a damaged file.

### Fixed

- Sheets append, update and batch update results now list each cell written and what Google stored there (for example `D8: 9`), so a value that landed in another column, or a formula that worked out to something else, shows before the write is reported as done. An update gets Google's copy only when its values fill a rectangle and the range is that rectangle or its first cell; any other update (a range wider than the values such as `A:B`, uneven rows, or a `null` that leaves a cell as it is) says to read the cells back, a few rows at a time, instead, so it never downloads whole columns. Up to 60 cells and 20 warnings are listed, each on one line of at most 200 characters. The append tool's description says where Google puts new rows: below the table in the range, from its first column.
- Gmail search returns the full HTML body for multipart messages with no plain-text body.
- Gmail label names, colors and filter text use the external-content envelope in tool results. The same values can be reused in Gmail label edits, label searches and filter edits. Sheets append, update and batch update wrap warning details, and clear wraps the range Google reports clearing.

- A damaged sign-in file and one the server may not read now get their own errors (logged as `TOKEN_CORRUPT` and `TOKEN_PERMISSION_DENIED`), each with its own fix, instead of one general load error. These, and a refused saved sign-in, now reach the tool result from a token refresh and from the calendar time zone lookup too, instead of becoming a retryable refresh failure, a signed-in account or a UTC answer. A token refresh no longer overwrites a sign-in file that changed into one the server cannot read while it ran. Each is logged with its code, and any other error reading the file now says what to do.
- The start-up sign-in banner is written to stderr in every log mode, so it never reaches the MCP protocol stream. The README now documents `LOG_MODE=strict` for stdio hosts.
- The live probes take the OAuth client only from `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, use only the chosen account, and expect the server's real tool list.
- Editing a calendar event (`manage_workspace_calendar_event` with `update_time`) now takes every field creating one does: description, location, guests, attachments, repeat rule, reminders and busy/free, as well as time, title and color, all in one update. Guests who stay on an edited guest list keep their replies, and new attachments are added to the ones already there.
- Guests given when editing an event (`attendees` with `update_time`) are added to the ones already invited: the request sends back every current guest row as the event read returned it, replies included, and an address already on the event is not invited twice. An edit that also changes the time or title now acts on its guests, where before it ignored them. To remove a guest, pass the whole new guest list with `expected_etag`, the etag of the event as last read: event reads (`get_workspace_calendar_event`, and `list_workspace_calendar_events` with `return_json`) now include it. If the event has changed since, nothing is changed, so a guest someone else added is never dropped. An `expected_etag` given with any other edit is honoured the same way, and one that is not a string is refused rather than ignored. When the event read does not return the whole guest list and a version for the event, an edit with guests is refused as a whole before Calendar writes. The reply's `guests` gives the mode used (`add` or `replace`) and what Google's reply confirms: a new guest it lists, or a replaced list only when the reply shows the whole list as written; otherwise `not_confirmed`, meaning Google accepted the edit but its reply leaves the guest outcome uncertain, even when some new guests are listed. `confirmed` and `notConfirmed` name the new guests the reply lists and does not list. It does not report whether invitations were delivered. Without `expected_etag`, guests who were all invited already change nothing: on their own the edit is refused with how to remove a guest instead, and with other changes those changes are made and the reply says the guest list was left as it is.
- A file given with an edit is uploaded only once the event has been found, is not cancelled, matches a given `expected_etag`, has a guest list that can be written and has a well-formed new time: a real date and clock time (RFC 3339, with an offset that exists, or local with `timeZone`) or a real `YYYY-MM-DD` date in the first `new_times` entry. The times are sent to Google as given. Rules only Google applies (a known time zone, an end after the start) are checked by Google after the upload, and a refusal then names each file left in Drive. If the event changes while the file uploads, a guest edit is refused and the reply names the uploaded file by its `driveFileId`, to attach next time rather than upload again.
- `respond_to_workspace_calendar_event` (and `respond_to_event`) accepts only `accept`, `decline`, `tentative` and `propose_new_time`, and refuses any other action, or none, before reading the event, pointing to `manage_workspace_calendar_event` for edits.
- A verified Gmail reply (`send_workspace_email` with `expected_thread_id`) checks the threading headers it sends: In-Reply-To and the References it keeps, at most 50. If any of them is malformed, the email is not sent. Valid replies thread as before.
- Accepting, declining or replying tentatively uses the selected invitation's version and preserves other guests. If Google returns an incomplete guest list, only the verified participant's reply is sent. The connector checks whether the reply was recorded before reporting success. If it cannot identify you as an attendee, such as when Google shows only a group address, it directs you to the invitation in Google Calendar. If Google cannot confirm the outcome after a write, check the invitation before replying again.
- Changing only a repeating event's repeat rule now keeps the changes made to single occurrences, or says which ones it could not keep, as a new series time already did. What someone else changed on an occurrence after the series was edited (its time, title, notes or location, or a tentative status) is left as they left it and listed as not kept, and the person's other changes to that occurrence are still put back (a guest's reply does not count, so a cancelled date the edit brought back is cancelled again); each occurrence is put back only if it is unchanged since it was read, and one that changed in the meantime (a guest's reply, say) is read again and its parts nobody else changed are still put back, a cancellation included. An edit someone makes to the whole series, such as a new title or length, just after the change is not taken for a change to one occurrence.
- When creating or editing an event with attachments fails before anything is written to the calendar (Google refuses the write, or a later attachment cannot be found), the files the call uploaded stay in Drive and the reply names each by its `driveFileId`, so the next attempt can attach them instead of uploading them again; once Google may have made the change, the reply says they may already be attached. An upload whose answer was lost is mentioned so it can be looked for in Drive.
- Each signed-in account now has a sign-in client of its own, and a renewed sign-in reaches that account's Gmail, Drive and Calendar clients already in use, so a call for one account always goes out with that account's sign-in, even while another account's call is running. Before, the accounts shared one client: a Gmail, Drive or Calendar call could go out signed in as whichever account had last set it, so an event's attachment could be uploaded to the other account's Drive.
- Getting a calendar event by its ID (`get_workspace_calendar_event`) now returns `deleted: true` when that event, or that occurrence of a repeating one, was deleted or cancelled. Google still answers for a deleted event, sometimes with few details, so it used to look live.

## [0.5.14] - 2026-12-04

### Changed

- Markdown written into Google Docs now shows as real headings, lists, bold, links and code instead of raw symbols.

### Fixed

- Documents created, replaced or added to now show their headings, lists, bold, italic, links and code as real formatting, instead of the markdown symbols they were written with ("## Plan", "**Friday**"). New paragraphs also no longer take on the heading, list or bold style of the paragraph before them; text added to the end of a line keeps that line's style.

## [0.5.13] - 2026-12-02

### Changed

- When Google asks you to sign in again partway through a task, you now get the sign-in prompt instead of a vague error, and nothing that may already have been written is done twice.

### Added

- Optional host renewal coordination admits each refresh and reports its outcome; unavailable coordinators wait without independent refresh or a false reconnect request.

### Changed

- `copy_workspace_document_tab` no longer needs `overwrite_existing: true` to copy into an existing tab; the tool stays marked destructive, so the host's permission settings decide when to ask. `send_chat_message` and `delete_drive_file` no longer tell the AI to confirm with the person first. A call that still passes it keeps working: it is ignored.

## [0.5.12] - 2026-11-29

### Changed

- The email card now tells Rebel about your edits as you make them, so when you ask Rebel in chat to send it, it sends the email as you edited it rather than the first draft.

## [0.5.11] - 2026-11-24

### Changed

- Changing a repeating series' time keeps single-entry moves, deletions and text changes, and reports other details

### Fixed

- Changing the time of a repeating calendar series no longer undoes what the person did to single entries of it. Entries they moved or deleted, and the title, notes and place they changed on one entry, are put back on the same date in the series' own time zone, including when the change moves the series to another time zone, without notifying guests again. Other details changed on one entry (guests, reminders and the like) are not written back, and the result lists them, with any change that could not be kept (for example when the series moves to another day), so the agent can tell the person.

## [0.5.10] - 2026-11-24

### Changed

- Gmail examples now show email bodies with real line breaks, so agents stop sending a literal backslash-n; the Docs append tool asks for real line breaks too.

### Security

- Calendar event ids, calendar ids and Docs tab ids now stay inside the untrusted-content envelope, since an event's creator, a shared calendar's owner or a document's author can choose them. The server strips the envelope from id arguments, so an id copied from a result still works when passed back.

## [0.5.9] - 2026-11-23

### Changed

- The Gmail send tool now says up front that it replies in a thread, and quoting is advice, never a reason to hold back an approved reply.

## [0.5.8] - 2026-11-22

### Changed

- Keeps the 'Your assistant sent the original version' notice on an edited email card through Cancel and Reopen; Cancel no longer says 'Nothing sent' after the assistant sent the original.

## [0.5.7] - 2026-11-21

### Changed

- Compose card declares its send so the host can mark a card sent when the assistant sends that same draft

## [0.5.6] - 2026-11-21

### Changed

- Shared-calendar edits and deletes, safer recurring deletes, the MCP SDK 1.x move; manage_workspace_attachment retired (use download/upload/delete_workspace_attachment)

### Security

- Chat space, contact, Meet conference record and transcript, and Slides presentation IDs must now be plain IDs (letters, digits, `-` and `_`). A malformed ID is refused before anything is sent to Google, so it can no longer point a request somewhere other than the named space, contact, transcript or presentation. The Slides read, list and get-slide tools now also accept a presentation URL, like the Slides update and thumbnail tools already did.
- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.
- When a Google request fails, the assistant now gets a short summary (what happened, status, Google's reason code and what to do next) with Google's own error text kept inside the untrusted-content envelope. Formula-overwrite refusals envelope sheet titles and formulas, and a failed formula check now says what Google returned (status and reason).
- Reading a document as raw JSON without naming a tab now lists named ranges the same way tab reads do, so a range name an editor chose never appears as a bare JSON key outside the untrusted-content envelope.
- Calendar and event IDs of `.` or `..` are now refused before anything is sent to Google, so a delete or edit can no longer reach the calendar itself instead of one event.
- Saved sign-in files are now read the way they are written: a file replaced by a link, or anything that is not a plain file, is refused instead of being followed. A refused sign-in token reaches the assistant with the reason; a refused accounts list stops the connector from starting.

### Removed

- The old all-in-one attachment tool, `manage_workspace_attachment` (also called `manage_attachment`), is gone. Use `download_workspace_attachment`, `upload_workspace_attachment` or `delete_workspace_attachment` instead; they do the same jobs, one each. Anything that still calls the old name by hand, such as a saved skill or automation, now gets an unknown-tool error and needs updating to one of the three.

### Fixed

- `manage_workspace_calendar_event` can now rename an event: pass `summary` with the `update_time` action, with or without new times. It and `delete_workspace_calendar_event` take an optional `calendar_id`, so events on shared calendars can be moved, renamed and deleted; without it they act on your primary calendar as before.
- Deleting "this and following" occurrences of a repeating event no longer removes earlier ones. It now acts only where the result is certain: a series with one repeat rule and no extra one-off dates, where the chosen occurrence has not been moved and its time is exact. The series then ends just before that occurrence, whatever the timezone of the computer running the connector, including a series limited by a count of occurrences. Anything else is refused before any change, with a message suggesting deleting the occurrences one by one, or deleting the series and recreating the part to keep.
- Deleting a whole repeating series by giving one of its occurrences now deletes the series, not only that occurrence. Deleting "this and following" from a series' first occurrence now deletes the whole series instead of keeping the first one.
- Deleting "this and following" never lengthens a series that already ends earlier.
- `list_workspace_drafts` names each draft it could not read and why, in a new `unreadableDrafts` result field, instead of silently leaving it out of the list.
- Corrected the `batch_update_workspace_document` examples to use Google Docs' native nested request keys.
- Calendar event attachments are now returned and attached as Drive files, with new content uploaded to Drive; Sheets anchor continuation tokens from spreadsheet and batch reads can be passed back as given.

## [0.5.5] - 2026-11-06

### Changed

- Compose cards keep the send warning and the failure reason on screen, and Retry sends again when a send is uncertain.

### Fixed

- Compose cards keep failed-send and blocked-send reasons visible when a send is uncertain, and Retry sends again after a failed draft save.

## [0.5.4] - 2026-11-06

### Changed

- Google rate limits: reads wait and retry, writes do not; failed series deletes report the error; adds dormant host-approved file reads.
- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

### Fixed

- If shortening a recurring event fails, report the error instead of deleting the whole series.
- When Google refuses a read because of its per-minute limit, wait and retry that one request; `Retry-After` can make the total longer than a minute and a half, with each wait capped at 64 seconds. Requests that succeeded are not repeated. Writes keep their ordinary retry rules; rate-limit failures give back-off advice, and some tools preserve Google's wrapped error text, without claiming the read retry window was exhausted. Exhausted read retries also give rate-limit advice rather than "reconnect the account".
- Page tokens and IDs in JSON results are returned exactly as Google sent them. Before, they were wrapped as untrusted content, so passing one into the next call (for example to fetch the next page) failed. Text from outside is still wrapped.

## [0.5.3] - 2026-11-03

### Changed

- Cards keep their send state in every copy and after a restart; a blocked send says why without a Retry that can't work.

### Fixed

- Compose cards hide Retry when sending is blocked by your settings, your organization or security policy. Cancel stays available; a stopped server still offers Retry.
- Send requests declare the host-neutral `_meta: { 'mcp-app/cardOutcome': 'sent' }` outcome.
- After your own setting blocks sending, Retry stays unavailable. Blocks are classified only by the host's closed reason, never the error wording.
- Cancel after a draft-save timeout says "Nothing sent" unless an earlier send remains uncertain.
- Compose cards keep their sent status across copies and reloads in supporting hosts. Reloaded cards show the send time without the sent contents. The sender keeps its posted contents even if confirmation arrives after a lost reply; malformed host timestamps omit the date.
- After an unconfirmed send, the check-before-resending notice stays visible while editing and returns on Reopen. Cancel keeps the same reminder. Calls blocked before sending, including `not-dispatched` failures, still say "Nothing sent" unless an earlier attempt may have gone through.

## [0.5.2] - 2026-11-03

### Changed

- The Gmail draft card's blocked-send note now says the person blocked sending and offers Gmail, instead of pointing to a Settings switch that may not exist.

### Fixed

- The blocked-send note on the Gmail draft card now says the person blocked sending and offers Gmail, instead of pointing to a Settings switch that may not exist.

## [0.5.1] - 2026-10-31

### Changed

- Spreadsheet value reads accept max_rows and max_cols limits, so large ranges can be returned in smaller slices.

### Fixed

- `read_workspace_spreadsheet_values` accepts `max_rows` and `max_cols` and limits the returned cells, including shaped reads and continuation pages. Invalid limits name `max_rows`/`max_cols` and ask for positive whole numbers. Anchor windows and tokens stay unchanged; truncating a page does not create or advance a continuation token.

### Changed

- The Gmail compose form and the `compose_workspace_email` tool description no longer name a particular host app: the lost-reply notices now start "No confirmation came back in time…" and the unconfirmed-sender notice reads "Couldn't confirm which email account to send from. Cancel, then ask your assistant to recreate this draft."

## [0.5.0] - 2026-10-15

### Changed

- Read, edit, add, reorder, delete and copy Google Docs tabs; duplicate, rename and reorder Sheets tabs and insert rows or columns; list_drive_files accepts a text orderBy.

### Added

- `list_workspace_document_tabs` returns the document's real tab tree: every tab and nested sub-tab with its id, parent, position and sub-tab count (optional word counts, and `return_json` for a flat JSON list). The synthetic `default` tab is no longer listed.
- `read_workspace_document` accepts `tab_id` (read one tab) or `all_tabs: true` (read every tab under `## Tab:` headings, sharing one `max_chars` budget and listing the tabs that did not fit). On these reads smart chips, people and dates appear as their text, list items start with `• ` and headings with `[H1]`…`[H6]`, `[Title]` or `[Subtitle]` (reads without a tab argument are unchanged).
- `append_to_workspace_document`, `replace_workspace_document` and `find_and_replace_workspace_document` accept `tab_id` to act on one tab only. `tab_id: "default"` means the first tab.
- New Docs tab tools: `add_workspace_document_tab` (optionally as a sub-tab, at a position), `update_workspace_document_tab` (rename, reorder or nest under another tab; `position` is the 0-based final position; the Docs API can't move a sub-tab back to the top level) and `delete_workspace_document_tab` (deletes the tab and all its sub-tabs; a tab with sub-tabs is refused unless `delete_sub_tabs: true` is passed). Tab titles are checked for uniqueness before any change. Update and delete refuse the `default` tab id; add accepts `parent_tab_id: "default"` (the first tab).
- `insert_workspace_document_text` inserts plain text in one tab right after or before a unique anchor text, or at the start of the paragraph that follows it (for example to fill the empty bullet under a heading), with an `expect_empty_paragraph` check (on by default when filling the next paragraph). Line endings are normalised and characters Google Docs can't store are left out before inserting.
- `copy_workspace_document_tab` copies one tab's content with its formatting (heading and paragraph styles, character styles and links, bullets and numbering, tables, page breaks and smart chips) into a new tab (`new_tab_title`, optionally nested and positioned) or into an existing tab, which is cleared first and needs `overwrite_existing: true`. Every check runs before the first write; a smart chip linking to a file you can't open becomes a titled link, and people and date chips become text; a Google rate limit hit while checking those files stops the copy before anything is written. The result reports what could not be copied (headers and footers, sub-tabs, images and other special elements) and starts with a `Verification:` line comparing text, heading types, paragraph formatting, bullets, list grouping and table shapes with the source; a failed verification is returned as an error result. If the copy stops part-way, the connector tries to delete a new tab again and the result says whether that worked; an existing target may be left cleared or partly written (the document's version history can restore it). If the copy completes but verification finds differences, the tab is kept so it can be checked, and the result is an error listing where it differs.
- New Sheets tab tools: `duplicate_workspace_spreadsheet_sheet` (copy a tab with its values, formulas and formatting under a new `title`, placed right after the source unless `position` is given) and `update_workspace_spreadsheet_sheet` (rename and/or move a tab; `position` is the 0-based final position, and a call that changes nothing makes no write). Both find the tab by `sheet_id` or by its exact name in `sheet_title`.
- `insert_workspace_spreadsheet_dimension` inserts 1 to 100 empty rows or columns at a 0-based `start_index` in a sheet (found by `sheet_id` or `sheet_title`), formatted like the row or column before them (or after, with `inherit_from: "after"`). The result names the inserted range in A1 notation; cells after the insert point move down or right.

### Changed

- Reading a document with several tabs without `tab_id` still returns the first tab, and now adds one header line saying how many tabs there are and how to read the others.
- `find_and_replace_workspace_document` without `tab_id` still replaces in every tab; on a document with several tabs the result now says so.
- The text results of `read_workspace_spreadsheet`, `read_workspace_spreadsheet_values` and `batch_read_workspace_spreadsheet_values` (including `value_view: "shaped"`) number rows with their sheet row numbers, so a read of `A20:C22` starts at row 20 instead of 1, as anchor reads already did. Values read with `major_dimension: "COLUMNS"` are still numbered from 1.

### Fixed

- `list_drive_files` accepts `options.orderBy` as a string (`"modifiedTime desc"`) as well as an array.

### Security

- Document titles in the results of `append_to_workspace_document`, `replace_workspace_document` and `find_and_replace_workspace_document` are now wrapped as untrusted content.
- Spreadsheet and sheet titles in the results of `list_workspace_spreadsheet_sheets` and `add_workspace_spreadsheet_sheet` are now wrapped as untrusted content.
- Google's error text in failed tab changes, anchored inserts and tab copies (Docs) and in failed sheet duplicates, updates and row or column inserts (Sheets) is wrapped as untrusted content. A one-tab JSON read returns the tab's named ranges as a list rather than a map keyed by range name, so range names are wrapped too.

## [0.4.2] - 2026-09-29

### Changed

- Read an email thread from a search result's message id: get_workspace_email_thread accepts message_id/messageId/id and threadId; search accepts limit/max_messages.

### Fixed

- `get_workspace_email_thread` now accepts a message id (`message_id`, `messageId` or `id`) and resolves its thread with one extra lookup, accepts `threadId` as an alias of `thread_id`, and reports a missing message as not found. `search_workspace_emails` accepts `limit` and `max_messages` as aliases of `max_results` and labels each hit's `thread_id`. The aliases are declared in the tool schemas instead of being rewritten silently.

## [0.4.1] - 2026-08-18

### Changed

- Make degraded Gmail reply-threading observable via a structured warning and preserve draft threadIds on body-only updates instead of silently unthreading

### Added

- The inline compose form (`compose_workspace_email`) gains a "Save draft"
  button (between Cancel and Send) that saves the edited email to Gmail Drafts
  via the existing `create_workspace_draft` tool instead of sending it. The
  saved-draft confirmation is terminal (no Reopen) so the form can't silently
  diverge from or duplicate the mailbox draft. The compose template's golden
  fixture was deliberately rebaselined for this behavioural delta (the byte
  change adds the draft-save UI and its lifecycle).

## [0.4.0] - 2026-08-08

### Changed

- Ship Google Tasks and Forms modules by default (106 to 116 tools): the ENABLE_GOOGLE_TASKS_FORMS flag is removed; scope gaps get reconnect guidance like every other module.

### Changed

- The Google Tasks and Forms tools are now always registered — the `ENABLE_GOOGLE_TASKS_FORMS` feature flag is removed. Previously the 6 Tasks and 4 Forms tools (and their OAuth scopes) were hidden unless the host set `ENABLE_GOOGLE_TASKS_FORMS=true`, which end users could not do; the connector now ships 116 tools by default instead of 106. Accounts connected before this change may lack the Tasks/Forms scopes and will get reconnect guidance from the scope check, same as any newly added scope.

## [0.3.0] - 2026-08-06

### Changed

- Add Google Chat and Meet modules, Drive activity, vacation responder, contacts write; deep auth-handoff fix; canonical envelopes; attachment race hardening

### Added

- Google Chat module: new `list_chat_spaces`, `list_chat_messages`, and `send_chat_message` tools (spaces, message history, and posting plain-text messages). Uses the narrow Chat scopes (`chat.spaces.readonly`, `chat.messages.readonly`, `chat.messages.create`), registered at startup — accounts connected before this change get reconnect guidance from the scope check. `send_chat_message` carries `destructiveHint`; space names, message text, and sender names are `<untrusted-content>`-enveloped.
- Google Meet read module: new `list_meet_conference_records`, `list_meet_transcripts`, and `get_meet_transcript_entries` tools (meeting recap: past conferences, their transcripts, and speaker-attributed transcript entries) via the Meet API v2. Read-only, using the `meetings.space.readonly` scope; transcript text and speaker names are enveloped.
- Drive activity queries: new `query_drive_activity` tool answers "what changed in this folder / shared drive / on this file" via the Drive Activity API v2 — action (edit, move, rename, delete, comment, …), timestamp, actors, and affected items, with pagination and the API's filter string (e.g. time ranges) passed through. Requires the new `drive.activity.readonly` scope (registered at startup; accounts connected before this change get reconnect guidance from the scope check). Item titles in the response are `<untrusted-content>`-enveloped.
- Gmail vacation responder and send-as read: new `update_workspace_vacation_responder` (turn the out-of-office auto-reply on/off, set subject/body, schedule start/end, restrict to contacts or domain) and `list_workspace_send_as` (list send-as aliases incl. signatures) tools. The update merges with the existing responder settings instead of wiping them (the Gmail API replaces the whole resource otherwise), defaults the start time to now when enabling, and accepts epoch-ms or ISO date strings for scheduling. `update_workspace_vacation_responder` carries `destructiveHint`; both use the already-registered `gmail.settings.basic` scope.
- Contacts write support: new `create_workspace_contact` and `update_workspace_contact` tools (name, email, phone, organization, job title, notes). Updates replace only the fields you pass and leave the rest of the contact untouched. Both carry `destructiveHint` and require the full Contacts permission — accounts that only granted read access get reconnect guidance. Write results are wrapped in `<untrusted-content>` envelopes like the existing read tools.

### Fixed

- An expired or revoked Google sign-in now reliably prompts a reconnect across every module. Previously, a first-request-of-the-session auth failure in Gmail or Contacts, and any auth failure in Tasks, Forms, Docs, Slides, Comments, or Sheets, collapsed to a plain error string: the shared service layer mangled the internal "needs to reconnect" code (`HTTP_AUTH_REQUIRED`), `validateScopes` reported an invalid grant as a generic scope problem, and the result-envelope services (`{ success: false }`) flattened the error to text. Auth-handoff errors (`AUTH_REQUIRED`, `TEMPORARY_AUTH_ERROR`) now pass through the service layer unchanged, so the host's reconnect prompt (or a "try again in a moment" for a transient refresh blip) shows instead of an opaque failure.
- `server.json` now declares every environment variable the connector reads: `GOOGLE_WORKSPACE_DISABLE_REFRESH` and `MCP_WORKSPACE_PATH` (previously undocumented despite being load-bearing for token refresh and attachment-path containment), plus the legacy `WORKSPACE_BASE_PATH` and `GAUTH_FILE` fallbacks, marked as deprecated in favour of their modern counterparts.
- `update_workspace_vacation_responder` no longer erases a pending scheduled end when you change something else: an omitted `end_time` now preserves the existing end, and removing one requires the explicit new `clear_end_time` parameter. An end already in the past is still not carried into a re-enable (Gmail requires start before end, and an expired end is meaningless).
- `update_workspace_vacation_responder` keeps an existing HTML auto-reply body as HTML when you don't pass a new body, instead of flattening the markup into the plain-text body.
- `update_workspace_vacation_responder` now rejects numeric Unix-seconds timestamps (e.g. `1786464000`), matching the existing rejection of digit-only strings — both must be epoch milliseconds in the unambiguous window `[1e12, 1e14)`. Previously a numeric seconds value was accepted and silently became a 1970-adjacent time.
- `update_workspace_vacation_responder` now rejects a non-boolean `clear_end_time` / `contacts_only` / `domain_only` (and `send_workspace_email` a non-boolean `is_html`) with `InvalidParams` instead of silently coercing a wrong-typed value (e.g. the string `"true"`) to absent.
- Tighter input validation on the new write tools: `update_workspace_contact` requires `resource_name` in the documented `people/<id>` form, contact `email_address` must look like an email address, `phone_number` must contain a digit, Chat space names must be exactly `spaces/<id>`, and Chat message text is capped at the API's documented 32,000-byte total message size (measured in UTF-8 bytes).

### Security

- The `<untrusted-content>` envelope helper now neutralises every case/whitespace close-tag variant (`</UNTRUSTED-CONTENT>`, `</untrusted-content >`, tab variants), not just the exact lowercase `</untrusted-content>` spelling — attacker-controlled Google text (Chat messages, Meet transcripts, Gmail signatures/vacation text, Contacts fields, Drive Activity titles) can no longer terminate the envelope from inside the payload. The helper is the canonical strong implementation (identical to the connector template's), is idempotent for same-source re-wraps, and its escaped form changes from the `&#47;` entity to a backslash-escaped slash.
- Path-based Gmail attachment reads no longer have a check-then-use race window: after the workspace-containment check the file's identity (device + inode) is pinned, the file is opened once (with `O_NOFOLLOW` where supported), and the opened descriptor's identity is re-verified before the read — so swapping either the final path component or an intermediate directory for an out-of-workspace symlink between check and read fails closed, and no Gmail request is made.

## [0.2.0] - 2026-07-29

### Changed

- Surface real Google API errors, auth-reconnect handoff on expired sign-in, shared-drive discovery + targeting in Drive tools, interactive Gmail compose view with Open-in-Gmail link

### Added

- New `list_shared_drives` tool: discover the shared drives an account can access (id, name, creation time), so agents can find shared-drive content instead of guessing. `list_drive_files` and `search_drive_files` gained optional `options.driveId` and `options.corpora` parameters for targeting a specific shared drive or searching across all drives (`corpora: 'allDrives'`). When `driveId` is set the connector forces `corpora: 'drive'` (the Drive API rejects any other pairing), overriding a caller-supplied value. The README now documents shared-drive behaviour, including the two Drive API limitations that can't be fixed connector-side (no `owners[]` on shared-drive-native files; Revisions API unsupported for shared-drive files).
- Compose email now keeps your message after it sends, instead of clearing it. Sending collapses to a "Email sent" summary with the time; Reopen shows a read-only copy of exactly what went out (From, To, CC/BCC, subject, and body) so there's no risk of resending. When the reply includes the message identifiers, an "Open in Gmail" button deep-links straight to the sent thread.

### Changed

- The compose email "finish in Gmail" fallback (shown when sending from Rebel is turned off in your settings) now recognises the block from structured error data forwarded by newer hosts, instead of relying only on the wording of the error message — so it keeps working even when the host shortens or rewords the error text.

### Fixed

- When a Gmail, Calendar, Contacts, Forms, Tasks, Docs, Slides, or Comments action fails, the connector now surfaces the real cause — the underlying Google API message and its HTTP status (e.g. "Requested entity was not found. (status 404)") — instead of collapsing every failure to a generic "Failed to …". Previously some failures dropped the detail entirely: Calendar attached it to an internal field the app never displays, and Contacts did the same, so you saw only a bare "Failed to …". The underlying cause is now carried in the message the app actually shows, making failures diagnosable rather than opaque.
- An expired or revoked Google sign-in hit while creating, updating, or deleting a calendar event now correctly prompts you to reconnect, instead of degrading to a generic failure message. The connector was dropping the internal "needs to reconnect" signal on the calendar paths — attaching it to a field the reconnect prompt didn't read, and, in the handler catch, rewrapping it in a way that discarded it — so both leaks are now closed. The shared mid-action token-refresh path (which sits behind Gmail, Calendar, and Contacts) already surfaced this signal and continues to. (A first-request-of-the-session sign-in failure in Gmail or Contacts, and authentication failures in Tasks, Forms, Docs, Slides, and Comments, still report a plain error for now — those flow through a shared service layer that reports the failure differently, and a deeper fix for it is tracked separately.)
- A temporary network hiccup while refreshing a Google account's sign-in no longer makes `list_workspace_accounts` report the account as disconnected. Such a blip now reports the account as still valid (with a "temporary error" status for anything that looks closer), matching how the connector already proceeds with the operation — so an assistant won't wrongly tell you to reconnect an account that's actually fine. A genuinely revoked or expired sign-in still correctly reports as needing reconnection.

## [0.1.5] - 2026-07-05

### Changed

- Compose email now shows a read-only From row with the sending account, or a clear notice when it can't be confirmed, so you can see which account will send before sending.

### Fixed

- The compose-email "Send email" button now works in hosts that sandbox the view without `allow-forms`. It was a form submit button, so native submission was blocked by the browser before the submit handler ran — clicking Send silently did nothing (no request, no error). It is now a plain button with a click handler, matching Cancel and Retry.

## [0.1.4] - 2026-07-01

### Changed

- Harden vendored atomicCredentialWrite (Buffer + temp-path chmod). Bound compose send with a client-side timeout so a lost reply can't hang silently. Clarify Gmail draft routing (save-to-drafts).

### Security

- Synced the vendored atomic credential-write helper to the upstream canonical copy: added `string | Buffer` data support and a temp-path `chmod` before rename. The existing `assertTargetIsNotSymlink` policy guard and guarded `O_NOFOLLOW` open flag are unchanged.

## [0.1.3] - 2026-05-28

### Fixed

- Drive mutating operations on Shared Drives now succeed instead of returning JSON-RPC `-32603` from a Google API 404. Added `supportsAllDrives: true` to `createFolder`, `uploadFile`, `downloadFile` (file metadata + media download — not export, which doesn't accept the flag), `createPermission`, `deleteFile`, `copyFile`, `moveFile` (both metadata read and parent reassignment), `trashFile`, and `untrashFile`. Read-only `files.list` paths and `downloadRevision`'s file-metadata lookup already passed the flag, and `revisions.list` / `revisions.get` intentionally remain unchanged because the Drive Revisions API does not accept `supportsAllDrives` and does not surface revisions for Shared Drive files. Fixes a case where the agent could stage signed PDFs locally but could not create the destination Shared Drive folder to upload them, blocking a "Contract Library Refresh" session.

## [0.1.2] - 2026-05-21

### Fixed

- `compose_workspace_email` now fails closed when invoked with empty/missing `to`, `subject`, or `body` instead of silently rendering a blank editable draft form. It raises a validation error whose message the host surfaces to the user (via the connector's structured error response), so the agent can re-prompt with concrete content. Recipients are also filtered for non-empty strings so `to: [""]` no longer slips past as a valid recipient list. Fixes the silent-failure mode where the agent would emit a `presentation: 'primary'` envelope with empty structured content, leaving the user staring at a blank form with no observable error.

## [0.1.1] - 2026-05-19

### Documentation

- Rewrote `README.md` to follow the structure in [`docs/CONNECTOR_README_GUIDE.md`](../../docs/CONNECTOR_README_GUIDE.md): added a licence badge, an italic positioning line, the `## Status` block with hyperlinked evidence and `Hosts tested` / `Machine-readable` rows, a `## Why this exists` section (preserving the `aaronsb/google-workspace-mcp` attribution), a `## Example interaction` block, `## Requirements`, `## Quick Start` (three blocks), `## Host configuration examples`, a `## Tools (94)` grouped table, and a `## Licence` section.
- Added the connector to the table in the repo-root `README.md`.

### Fixed

- `STATUS.json.hostsTested` was an empty array; populated with `mindstone-rebel` to reflect the host this connector ships with.

### Planned
- Add cross-process credential locking for refresh/write races in v0.1.1.
- Add broader PII redaction and error summarisation hardening in v0.1.1.
- Exact-pin runtime dependencies in v0.1.1 after the cohort policy lands.
- Migrate to `McpServer` + `registerTool` + Zod schemas in v0.2.0 or later.
- Add Zod validation for Google API response payloads in v0.2.0 or later.
- Unify account slug generation with the host `generateInstanceId` helper in v0.2.0 or later.

### Known limitations
- v0.1.0 keeps the existing host-catalog `_meta.com.mindstone.rebel` manifest bridge for round-trip identity.

### Removed
- Dead unused legacy `src/utils/token.ts` and `src/utils/account.ts` modules. Use `modules/accounts/token.ts` and `modules/accounts/manager.ts` instead.

## [0.1.0] - 2026-05-19

### Added
- Initial Google Workspace MCP server with tools for Gmail, Calendar, Drive, Docs, Sheets, Slides, Contacts, Comments, and account diagnostics.
- Optional Google Tasks and Forms tools behind `ENABLE_GOOGLE_TASKS_FORMS=true`.
- Host-orchestrated OAuth setup via structured `auth_required` responses.

### Security
- Removed the bundled callback server so OAuth URLs and callback handling stay with the MCP host.
- Added atomic credential writes, token-refresh disable gating, request timeouts, and internal-reference checks.
- Sanitized attachment filenames to prevent path traversal via crafted `upload_workspace_attachment` filename argument.
- Extended `<untrusted-content>` envelope coverage to Contacts, Calendar, Comments, Forms, Tasks, and JSON-return paths.
- Completed Drive recovery-guidance contract coverage.
