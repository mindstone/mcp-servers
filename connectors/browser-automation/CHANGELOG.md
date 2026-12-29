# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.5.0] - 2026-12-29

### Changed

- Starts the browser hidden instead of showing a window; one opens for sign-in. Encrypts saved sign-ins when the host supplies a key. No default idle limit. Drops browsers on another computer.

### Changed

- **Changed default behaviour:** the browser now starts hidden. Earlier versions showed a window unless you turned it off. To keep the window, set `BROWSER_AUTOMATION_SHOW_WINDOW=true`. An existing `AGENT_BROWSER_SHOW_WINDOW` setting still works.
- Signing in still opens a window. If a hidden browser is already open, `browser_authenticate` no longer replaces it: it lists the open pages and asks for `browser_close` first.
- The one-hour idle limit is off. A hidden browser used to close after an hour without use, losing its open pages. Now the browser, with its sign-ins and local debugging connection, stays open until the server stops, unless you close it first or set a limit with `AGENT_BROWSER_IDLE_TIMEOUT_MS`.
- The server now checks whether the browser window is showing before each command, which needs a Chrome-family browser on the same computer. A remote browser, for example one set with `AGENT_BROWSER_CDP`, no longer works: the first step may still run there, and later steps are refused. Use a browser on the same computer, or stay on version 0.4.3.
- Hosts can now supply a key to encrypt saved browser sign-ins and bring existing sign-ins across automatically.

## [0.4.3] - 2026-12-17

### Changed

- Preserve existing PDFs when an overwrite fails, and make the connector documentation host-neutral.

## [0.4.2] - 2026-12-17

### Changed

- Typed text stays off the browser tool's command line; held actions report as not done; annotated screenshots and close work again.

### Changed

- `browser_click`'s description no longer tells the AI to check with the user before a click that submits, sends, deletes or pays; the person's permission settings decide that

### Fixed

- agent-browser no longer refuses annotated screenshots, and closing the browser again clears stored session settings agent-browser refuses to load.
- An action that agent-browser's own confirm-actions setting holds for confirmation is reported as not done, instead of as done.

### Security

- Text the connector types into web pages no longer appears on the browser tool's command line.

## [0.4.1] - 2026-12-04

### Changed

- Pins agent-browser 0.43.0 and keeps snapshot field labels out of command arguments

### Added

- Page snapshots include field labels, input types and autocomplete hints, so hosts can mask sensitive approval previews without reading field values.
  A field whose details can't be looked up (it changed as the page re-rendered) is left out of that list rather than failing the snapshot.

## [0.4.0] - 2026-11-29

### Changed

- Under a host that authorizes file writes, saves and downloads go where the host's own file permissions allow, with its usual approval for other folders; standalone keeps the workspace check.

### Changed

- Tool descriptions no longer tell the assistant to ask before running page scripts; the tools stay marked destructive so the host decides.

## [0.3.0] - 2026-11-27

### Changed

- Native agent-browser 0.43.0, config isolated from the host folder, stricter tab ids, and untrusted-content envelopes on every echoed value

### Security

- Run `agent-browser` in the connector's own folder, so a project `agent-browser.json` in the folder the host started the connector from is no longer loaded. That file can choose which program the CLI launches. Your own `~/.agent-browser/config.json` still applies, and `AGENT_BROWSER_CONFIG` still picks a config file. Relative paths in agent-browser settings now resolve from the connector's own folder (where its package is installed) instead of the host's folder, so give full paths.

- Text from the service that contains an untrusted-content tag is now escaped the same way as in every other connector, open and close tags alike, keeping the original spelling, so the assistant still reads that text as outside content.

- An unexpected error's message, and a rejected URL or file path repeated in an error, now reach the assistant inside an untrusted-content envelope, like the CLI's own error output, since they can carry text from a page.

- Arguments the assistant may have copied from a page (a selector, an option value, a key, a URL) are no longer repeated in plain text: a successful click, fill, type, key press, select, hover, wait, upload or navigation now returns a fixed message, and `browser_authenticate`'s URL and `browser_pdf`'s saved path come back inside an untrusted-content envelope. Errors the MCP SDK raises before a tool runs, such as an argument that fails the tool's schema or an unknown tool name, now use the same envelope too.

### Changed

- Upgrade `agent-browser` from 0.33.2 to 0.43.0. A stuck tab no longer breaks the whole browser session, restoring a saved session no longer exposes its sign-ins to the page's scripts, and sessions are reused and relaunched more reliably. The native binary now comes from agent-browser's per-platform package, and switching tabs with `browser_tabs` sends the tab ids the tab list shows (`t1`, `t2`, ...), the only form the new CLI accepts.

- `browser_tabs` now says it can also open and close tabs, and `browser_click` reminds the assistant to check with the user before a click that sends, deletes or pays.

## [0.2.6] - 2026-11-06

### Changed

- Stop the browser however the quit goes, always run the bundled binary, and refuse tool values that are exactly a command-line option.
- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.
- Always run the bundled `agent-browser`. An `agent-browser` on PATH is no longer preferred: npm's is a Node wrapper, and commands run through it could not be ended. A session or namespace set in an `agent-browser` config file is no longer used; set `AGENT_BROWSER_SESSION` or `AGENT_BROWSER_NAMESPACE` instead.

### Security

- Refuse a tool value that is exactly a command-line option, such as `--name` or `-n`. The `agent-browser` CLI reads such a value as an option wherever it appears, and it has no way to mark the end of its options. Longer text and numbers are unaffected.

### Fixed

- The browser and its `agent-browser` background process now stop when the host app quits even if a page is hanging, the network is down or no browser could be started. Closing used to need a working browser and to finish inside the host's short stop grace. A process of its own now finishes the close after the server has gone, and force-stops a background process that a close cannot reach within 8 seconds; a force-stop cannot save the session.
- `browser_close` no longer tries to launch a browser before closing.
- A browser command that times out now really ends. The bundled `agent-browser` runs directly instead of through its Node wrapper, which left the real command running, where it could start the background process again.

## [0.2.5] - 2026-11-03

### Changed

- Close the browser when the host stops the server, and describe the connector by what it does for people.

### Fixed

- The browser and its `agent-browser` background process no longer keep running after the host app quits. A later run no longer picks up that old browser with stale settings, which could keep bringing the window in front of other apps. The server now closes the browser when the host stops it, saving the session first.

### Added

- The server declares the experimental capability `super-mcp/keep-alive`, so a host that stops idle servers keeps it (and its open browser) running until the host itself stops.

## [0.2.4] - 2026-10-28

### Changed

- Fix Windows: start the bundled agent-browser CLI with the server's own Node, so tools work on a fresh install and multi-line text arrives whole.

### Fixed

- On Windows the server could not start its browser CLI, so every tool failed; it now starts, and text with several lines arrives whole.

### Changed

- `agent-browser` (0.33.2) is now a dependency, run with the server's own Node when none is on PATH; `npx` is no longer used at run time.

## [0.2.3] - 2026-10-26

### Changed

- Turn off the periodic session autosave by default, so a visible browser window stops jumping in front of other apps every 30 seconds.

### Fixed

- The connector now turns off `agent-browser`'s periodic session autosave by default (`AGENT_BROWSER_AUTOSAVE_INTERVAL_MS=0`; requires `agent-browser` 0.31.2 or later), because each periodic save could bring a visible browser window in front of other apps every 30 seconds. The session is still saved when the browser closes. Takes effect when a new, compatible `agent-browser` daemon starts under the updated connector; an already-running daemon keeps its previous autosave setting until it exits. Set the variable to restore periodic saves.

## [0.2.2] - 2026-08-10

### Changed

- Close the upload leaf-swap with O_NOFOLLOW + inode binding, and refuse directory overwrite atomically.

### Fixed
- `browser_upload` closes the swap window between path validation and open: the validated source is now opened once with `O_NOFOLLOW` (a post-validation leaf swap for a symlink fails instead of being followed outside the workspace) and `O_NONBLOCK` (a planted FIFO can no longer wedge the connector by blocking the open), and the opened descriptor is bound to a fresh confined resolution by device+inode, so an intermediate-directory or leaf swap after validation is refused with `UPLOAD_SOURCE_CHANGED` instead of staging a file outside the workspace.
- `browser_pdf` with `overwrite: true` on a destination that is a directory now fails with `DESTINATION_IS_DIRECTORY` instead of a raw filesystem error; the overwrite delete is a bare `unlink`, which refuses directories atomically and can never recurse into a directory tree.

## [0.2.1] - 2026-08-08

### Changed

- Enable browser_evaluate by default: the BROWSER_AUTOMATION_ALLOW_EVAL gate is removed; invocation gating is the host tool-approval layer's job.

### Removed
- `BROWSER_AUTOMATION_ALLOW_EVAL` opt-in gate: `browser_evaluate` now runs by default — it is registered unconditionally (capability-first), keeping `destructiveHint: true` so the host's tool-approval layer gates each invocation with explicit user confirmation. The env var is no longer consulted and has been dropped from `server.json` and the README. (Released as a patch; `npm run mcp:release` promotes this entry.)

## [0.2.0] - 2026-08-07

### Changed

- Browser automation connector: canonical snapshot envelopes, untrusted-content fencing, and hardening sync; expanded navigation/interaction actions.

### Added
- `browser_get_text` — clean page-text extraction (whole page or a single element) for reading and summarising workflows.
- `browser_pdf` — save the current page as a PDF. Output paths are constrained to the workspace directory (`MCP_WORKSPACE_PATH`, or the system temp directory when unset) with canonical containment that refuses `..` traversal, out-of-workspace absolutes, and symlink escapes.
- `browser_upload` — upload files to a page file input. Source paths are constrained to the same workspace sandbox as `browser_pdf`.

### Changed
- Bumped the `agent-browser` npx fallback pin from 0.26.0 to 0.33.2 (verified against the connector's full command surface).
- `browser_pdf` gains an `overwrite` parameter (default `false`): an existing file at `file_path` is now refused with `FILE_EXISTS` instead of being silently replaced, unless `overwrite: true` is passed.
- `browser_upload` and `browser_pdf` now declare `destructiveHint: true` so hosts can require user confirmation; empty `ref` / `file_path` values are rejected at the schema boundary.

### Fixed
- A `MCP_WORKSPACE_PATH` that cannot be canonicalised now fails closed (`WORKSPACE_ROOT_UNAVAILABLE`, with a stderr warning) instead of silently weakening the workspace containment checks.

### Security
- All page-authored text returned to the model — accessibility snapshots, page text, titles, URLs, tab lists, and `browser_evaluate` output — is now wrapped in `<untrusted-content source="…">` envelopes with close-tag breakout escaping (security invariant #6; FOX-3490 remediation).
- CLI-derived error text (`stderr`/`stdout`, which can carry page-authored content including forged envelope close tags) and the short-output text fallback of `browser_screenshot` are now enveloped as untrusted content instead of reaching the model raw. Timeout errors name only the subcommand rather than echoing the full argument vector, which could carry URLs with userinfo, typed values, or evaluation scripts.
- `browser_upload` sources are opened exactly once, verified via `fstat` to be regular files (directories, FIFOs, sockets, and devices are refused), and streamed through that descriptor into a fresh private staging directory (mode 0700) under the canonical workspace root; the CLI consumes only the staged copy, narrowing the check-then-use window between validation and upload to the sub-millisecond realpath-to-open race.
- `browser_pdf` output is written by the CLI into a fresh private staging directory and installed at the validated destination with exclusive-create semantics, so a file or symlink planted at the destination leaf after validation is refused instead of written through.
- `browser_pdf` install now pins the destination directory's canonical identity before the CLI runs (creating the parent up front) and re-verifies it after the CLI call and before writing: an intermediate directory swapped to a symlink during generation is refused with `PATH_OUTSIDE_WORKSPACE` instead of redirecting the write — or, with `overwrite: true`, the preceding delete — outside the workspace.

## [0.1.8] - 2026-07-01

### Changed

- Rework README to explain when to choose this connector, what browser tasks it helps with, and how the visible-by-default session model helps users follow and trust the automation.
- Reworked `README.md` to explain when to choose this connector, what browser tasks it is useful for, and how its visible-by-default session model helps users follow and trust the automation.

## [0.1.7] - 2026-05-14
### Added
- **browser-automation**: Visible by default, gated by AGENT_BROWSER_SHOW_WINDOW. Restores the trust-by-transparency UX (regressed in 0.1.5) so users can watch the browser work; hosts can opt out by setting AGENT_BROWSER_SHOW_WINDOW=false.

### Fixed
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.1.6] - 2026-05-04

### Added
- **registry**: Cohort B + C backfill — 13 OSS connectors get server.json (12 also get mcpName). google-analytics, hubspot, outreach, quickbooks, salesforce, servicenow, slack, workday, zendesk, office (5-service consolidator), apple-shortcuts, browser-automation, email-imap each gain a registry-shaped server.json validated against registry.modelcontextprotocol.io. mcpName added to 12 of 13 package.json files; browser-automation deferred due to a concurrent agent's uncommitted 0.1.5→0.1.6 version bump in the same file.
- **registry**: cohort review fixes + Office environment variables renamed to the MCP_OFFICE_* prefix + browser-automation mcpName.

### Fixed
- **browser-automation**: gate browser_evaluate + scheme deny-list (M3.12)

## [0.1.5] - 2026-04-29

### Fixed
- **browser-automation**: Drop --headless injection and fix BINARY_NOT_FOUND mislabeling. Bumps to 0.1.5; agent-browser parses the first positional as the command, so prepending --headless made every CLI call exit 1.

## [0.1.4] - 2026-04-29

### Fixed
- **browser-automation**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.1.4. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

## [0.1.3] - 2026-04-29

### Fixed
- **browser-automation**: Install graceful-fs at boot to mitigate EMFILE bursts. Long-running browser-automation sessions (notably on Windows where the FD/handle ceiling is tight) can exhaust file descriptors; gracefulify retries fs operations on EMFILE/ENFILE.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.1.2] - 2026-04-29

### Added
- **browser-automation**: Port Browser Automation MCP connector to OSS npm package.
