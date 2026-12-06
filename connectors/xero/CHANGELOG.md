# Changelog

All notable changes to `@mindstone/mcp-server-xero` are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Sign-in refresh requests have a 30-second limit covering the request and its response body, and refuse redirects so credentials stay at the token endpoint.
- Hosts can optionally coordinate sign-in renewal through `MCP_RENEWAL_COORDINATOR_STATE`, so concurrent connector processes share one renewal. Without it, the connector refreshes its own sign-in.

### Fixed

- In refresh-token mode, the next call requests a fresh access token after Xero rejects one, with or without a coordinating host.
- When the host hands over another sign-in, Xero looks up the company for that sign-in before making accounting requests.
- Correcting sign-in settings retries a previously rejected renewal without restarting.
- Failed sign-in renewals keep reconnect and retry guidance when the host manages renewal.
- A renewal already in progress no longer saves over a newer sign-in that has its own refresh token.
- Renewal coordination now sees settings loaded from `.env`, and a rejected coordinated sign-in opens the browser sign-in flow again. Rejected refresh tokens are not sent repeatedly.
- Timeouts, rate limits and service failures prompt a retry, with or without a coordinating host. Coordinator replies are limited to 64 KiB and checked against the requested operation.
- Every request within a tool call uses the company and sign-in it started with. A different sign-in takes effect on the next call.
- If the service rejects a renewed access token before a save starts, the connector skips the save. If it learns of the rejection before reporting the renewal, it reports uncertainty. If a rejection arrives during either step, the connector renews again before using the sign-in and sends an uncertainty report when the host coordinates renewal.

## [0.2.0] - 2026-12-03

### Changed

- Answers finance questions in a few calls: totals by supplier and customer, date and status filters, and reports as plain tables.

### Added

- `summarise-spend-by-supplier` totals a period's spending by supplier in one call, from bills, card and bank spend and supplier credits, optionally for chosen accounts. A question like "what are my biggest software subscriptions by cost" now takes a few calls instead of reading every bill.
- `summarise-sales-by-customer` does the same for sales: invoices, money received and customer credits.
- `list-bank-transactions` and `list-credit-notes` filter by type and dates; `list-invoices` filters by due date (for overdue invoices) and no longer needs invoice numbers to show line items. All three show line items and take up to 1000 a page.
- `list-accounts` filters by account class and shows each account's class and bank account type.
- `list-profit-and-loss` takes a tracking category and option.

### Changed

- Reports (profit and loss, balance sheet, trial balance, bank, budget and executive summaries, aged receivables and payables) come back as plain tables with their titles and column headings, a fraction of the length of Xero's raw rows.
- `list-payments` and `list-manual-journals` return 100 a page instead of 10, and no list tool tells the AI to ask the person before running it.

### Fixed

- `list-profit-and-loss` named the day it ran as the report's period; it now shows the period the report covers.
- `list-organisation-details` printed fallback code (`|| "No …"`) after every value; it now shows the value, or the fallback when there is none.
- `list-items` no longer sends its page number to Xero as the decimal-places setting (FOX-12210).
- The aged receivables tool's date descriptions spoke of payable invoices.

## [0.1.4] - 2026-11-24

### Changed

- Profit and loss reports apply the standard-layout and payments-only choices as asked; error text is the connector's own; Xero requests time out after 30 seconds.

### Fixed

- `list-profit-and-loss` now applies the standard-layout and payments-only choices as asked. Before, the payments-only choice was sent as the standard-layout option, and payments-only was never applied.

### Security

- Only error text this connector wrote reaches the AI. An unexpected error (a bug, a dropped connection, an SDK failure) is reported as a fixed sentence, so it can no longer quote internal details; Xero's own explanation of a refused request (a 4xx, such as a validation message) is still passed on; the body of a Xero server error (a 5xx) is not.
- Every request to Xero, including the sign-in and company-list requests and every API call made through xero-node, now gives up after 30 seconds and says Xero did not answer in time, instead of waiting forever. A timed-out or unreachable API call now ends with that message; before, xero-node could leave it waiting with no answer.

## [0.1.3] - 2026-11-16

### Changed

- Sign in with Xero: a free Xero Web app now works, alongside Custom Connections.

### Added

- Sign in with Xero: a free Xero Web app now works too. With `XERO_REFRESH_TOKEN` set, the server renews its access token itself and hands each new refresh token to Rebel to keep. The new `xero_sign_in` tool signs in (through Rebel) when the keys belong to a Web app, and just checks the connection for a Custom Connection, which keeps working as before.

### Security

- The connector's own sign-in requests (the token grants and the company list) refuse redirects, so a token or the app's keys are never resent to another host. API calls made through xero-node keep its default redirect handling.
- Sign in with Xero opens the browser only when the saved sign-in has expired or been revoked. A rate limit, timeout or Xero outage says to try again, and keys Xero refuses say to check them.

## [0.1.2] - 2026-11-14

### Changed

- Setup errors now name exactly which Xero scopes are missing; envelope helper re-synced.

### Changed

- When Xero refuses the token because the Custom Connection lacks a scope, the error now names exactly the missing scopes instead of listing all 19, by asking Xero for each scope on its own.

### Security

- Re-synced the vendored `<untrusted-content>` envelope helper with the template: slash-delimited envelope tags inside wrapped content are now also neutralised, so they can no longer be read as an envelope boundary.
- The re-synced helper escapes only the start of an embedded envelope tag (`<\untrusted-content`, `<\/untrusted-content`), so wrapping text that holds many unfinished tags no longer takes quadratic time, and unwrapping gives back the original text exactly.

## [0.1.1] - 2026-08-09

### Changed

- Flag all 66 handler error returns with isError across 61 tool files; align package author with the maintained-fork provenance.

### Fixed
- All 66 handler-level error returns across the tool set now set `isError: true` (previously only the factory catch path flagged errors), so clients can reliably distinguish error results from successful text.
- `package.json` `author` now reads `Mindstone <support@mindstone.ai>`, matching the maintained-fork Provenance section in the README.

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical hardened reference: attribute-bearing close-tag variants (`</untrusted-content foo>`) and spoofed open tags inside wrapped content are now escaped, closing an envelope-breakout gap an LLM parser could read as an envelope boundary.

## [0.1.0] - 2026-08-08

### Changed

- First Mindstone-owned release of the Xero connector (maintained build of Xero's community server): canonical envelopes, expanded bank/budget/report tools, writes enabled by default.

### Added
- New report tools: `list-bank-summary` (per-account balances and movements), `list-budget-summary` (budget vs actuals), and `list-executive-summary` (key financial metrics snapshot). These use the report scopes the connector already requests.
- New `email-invoice` tool that emails a copy of an AUTHORISED invoice to its related contact via Xero.
- New purchase order tools: `list-purchase-orders` (status/date filters, sorting, pagination) and `create-purchase-order` (defaults to DRAFT; optional currency validated against the organisation before any write). Purchase orders are covered by the `accounting.invoices` scope the connector already requests.

### Changed
- Write tools (create/update/delete, history notes, emailing invoices) are enabled by default; the `XERO_ALLOW_WRITES` environment-variable gate has been removed. Write approval is the host application's responsibility (e.g. its tool-approval layer), keeping the connector capability-first.

### Security
- Wrap all tool output text in `<untrusted-content>` envelopes with close-tag breakout escaping, so Xero-authored text (contact names, line item descriptions, history details, validation messages) is presented to the model as data, not instructions.
- Errors thrown from a tool handler now pass through the same `<untrusted-content>` envelope and error formatting as returned results, instead of reaching the model as raw unwrapped text.
- Unknown thrown values are no longer `JSON.stringify`-ed into error messages, so SDK rejections carrying request headers can never leak credentials into model-visible output.

### Fixed
- A failed deep link lookup no longer turns a successful create/update into a tool error; the link is now best-effort and omitted when it cannot be resolved, so the model does not retry (and duplicate) a completed write.
- Report the actual package version in the MCP server metadata instead of a hardcoded `1.0.0`.

## [0.0.17] - 2026-06-09

### Added
- Added a `list-currencies` tool that reports currencies enabled in the connected Xero organisation.

### Fixed
- Validate requested invoice currencies against the connected organisation before creating or updating invoices, so unsupported currencies fail before any invoice write.
- Surface Xero validation errors from SDK responses without exposing token-bearing request headers.

## [0.0.16] - 2026-06-09

### Fixed
- Replaced unavailable legacy Custom Connection scopes (`accounting.transactions` and `accounting.reports.read`) with the granular scopes exposed by Xero's Custom Connection portal.
- Kept token request scope guidance, invalid-scope errors, and setup instructions aligned through a shared scope list.

## [0.0.15] - 2026-06-08

### Added
- Initial Mindstone-scoped Xero connector fork based on the Xero fork lineage through `@harrybloom18/xero-mcp-server@0.0.14-fix.5`.
- Added optional invoice `currencyCode` support for invoice creation and draft invoice updates.
- Preserved invoice attachment tools from the current Rebel-pinned `0.0.14-fix.4` fork.
- Preserved history and note tools from the `0.0.14-fix.5` fork.

### Security
- Format Xero SDK errors using whitelisted fields so token-bearing request headers are not returned to the model.
