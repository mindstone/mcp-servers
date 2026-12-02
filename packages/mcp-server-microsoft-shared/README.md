# @mindstone/mcp-server-microsoft-shared

Shared Microsoft Graph client, token persistence, structured logger, timezone
mapping, and types used by the `@mindstone/mcp-server-microsoft-*` connector
family (Mail, Calendar, Files, Teams, SharePoint).

This package exposes no MCP tools and ships no `bin`. It is consumed only by
its sibling Microsoft connector packages as a pinned `dependencies` entry.

## Installation

```bash
npm install @mindstone/mcp-server-microsoft-shared@0.1.0
```

## Exports

- `TokenProvider` — per-account token persistence (atomic write, cross-process
  refresh-race protection, host-injected refresh-disable gate).
- `MicrosoftRefreshDisabledError` — thrown by `TokenProvider.getAccessToken`
  when the access token is expired and the host has set `MICROSOFT_DISABLE_REFRESH=1`.
- `MicrosoftCredentialFileError` — thrown by `TokenProvider.loadToken` /
  `loadAccounts` (and so `getAccessToken`) when a token or accounts file is
  refused or invalid; carries a fixed message and a `reason` code.
- `createGraphClient`, `createGraphClientWithRetry`, `listMicrosoftAccounts`,
  `getTokenProvider`, `checkGraphConnection` — Microsoft Graph client factory.
- `createLogger` — structured stderr logger.
- `windowsToIanaTimezone` — Windows timezone name → IANA identifier mapping.
- Types and helpers from `./types.js`: `MicrosoftAccount`, `AccountsConfig`,
  `ToolResult`, `successResult`, `errorResult`, `formatGraphError`,
  `formatAuthRequiredError`, `detectAuthRequiredReason`, `hasScope`,
  `SHAREPOINT_REQUIRED_SCOPE`, and Graph response shapes for email, calendar,
  drive, chats, mail folders, calendars, and SharePoint resources.

## Configuration

`TokenProvider` is constructed with a config directory and OAuth client ID.
Token storage layout (host-owned, consumed by every Microsoft connector):

```
<configDir>/
  accounts.json
  credentials/
    <sanitised-email>.token.json
```

Filenames sanitise email addresses via `email.replace(/[^a-zA-Z0-9]/g, '-')`
(unchanged from the bundled predecessor).

Host-injected environment variables interpreted by this library:

| Variable | Effect |
| --- | --- |
| `MICROSOFT_DISABLE_REFRESH` | When set to `"1"`, `TokenProvider.getAccessToken` throws `MicrosoftRefreshDisabledError` rather than calling Microsoft's token endpoint. The host owns refresh-token rotation in this mode. |

`MICROSOFT_DISABLE_REFRESH` is intentionally not a user-facing setup variable.

## Security notes

- Token and account writes use temp-file plus rename, restrictive permissions
  (`0o600` files, `0o700` directories), fsync, symlink rejection, and a stale
  temp-file sweep on initialisation.
- Token refresh can be disabled by the host so a single authority owns
  refresh-token rotation; in that mode the connector throws a structured
  `MicrosoftRefreshDisabledError` which callers translate into the host-neutral
  `auth_required` envelope.
- Token and account reads refuse symlinks, non-regular files (directories,
  FIFOs, devices), a file whose opened identity differs from its path, and
  files over 64 KiB, then schema-check the JSON. A refused or corrupt file
  throws `MicrosoftCredentialFileError`, whose message names no path or file
  content (its `reason` code says why, for logs). A missing file still reads
  as no accounts / no token.

## Attribution

This package is a strict 1:1 OSS port of an in-process Microsoft Graph
helper library, with cohort hygiene fixes (atomic credential writes,
host-injected refresh-disable gate, internal-reference scrub).

### Optional host renewal coordination

Hosts may set `MICROSOFT_RENEWAL_COORDINATOR_STATE` to a regular JSON state file containing
`{"port": 12345, "token": "host-generated-bearer-token"}`. All five Microsoft connectors
use this shared setting. The library sends authenticated POST requests to
`http://127.0.0.1:<port>/credentials/renewal`: `beforeRefresh` admits each provider attempt,
and `publishRefresh` reports its outcome after saving new tokens. The grant identity is
`{provider: "microsoft", relativePath: "credentials/<sanitised-email>.token.json"}`,
relative to the configured Microsoft storage folder. The host must use the same identity.

This is an optional host feature: unset means ordinary standalone refresh, and `legacy`
from the coordinator also preserves that path. `MICROSOFT_DISABLE_REFRESH=1` retains its
existing meaning. A configured coordinator that is unavailable makes renewal wait; a
still-usable access token may serve the request, otherwise the error is temporary and
never asks for reconnection. The library never refreshes independently on coordinator
failure. Pending outcomes are published before another attempt; operation IDs and pending
publications are retained for the life of the connector process. Microsoft responses that
omit a new refresh token keep the token used for the permitted attempt.
