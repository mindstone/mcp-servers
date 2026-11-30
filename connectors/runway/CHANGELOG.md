# Changelog

All notable changes to this connector are documented here.

This file follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The history below `[Unreleased]` was reconstructed from git history during the
`@mindstone-engineering` to `@mindstone` npm scope migration; subsequent entries
are maintained manually as part of the PR review checklist.

## [Unreleased]

## [0.8.1] - 2026-11-30

### Changed

- Under Rebel, a download to an approved folder that does not exist yet creates the folder before saving; standalone is unchanged.

## [0.8.0] - 2026-11-29

### Changed

- Under Rebel, saves and downloads go where Rebel's own file permissions allow, with its usual approval for other folders; standalone keeps the workspace check.

## [0.7.0] - 2026-11-26

### Changed

- Adds 10 video and 9 image models Runway resells (Wan, Hailuo, Grok, Ideogram and more), taken from Runway public docs and never called live; fixes sound-effect cost text.

### Added

- More models Runway resells, from its public API spec and pricing guide; never called against the live API, so a wrong one fails for that model only. Video (`generate_video_from_image` and `generate_video_from_text`): `kling_4_flash`, `seedance2_5_flash`, `gemini_omni_flash_1.2`, `hailuo3`, `h3_max`, `wan3`, `wan3_prime`, `grok_imagine_1_5`, `grok_imagine_1_5_lite` and `happyhorse_1_0`. Images (`generate_image`): `gemini_image3.1_flash`, `gemini_image3.1_flash_lite`, `nano_banana_2.1`, `seedream5.5`, `minimax_h3_image`, `ideogram_4_5`, `grok_imagine_image_2`, `muse_image` and `bria_fibo_1_5`.
- A `resolution` option on both video tools, for the models priced by resolution (`hailuo3`, `h3_max`, `grok_imagine_1_5`, `happyhorse_1_0`).
- `scripts/generate-resold-specs.mjs`, which writes each resold model's accepted fields and limits from Runway's published API spec into `src/tools/resold-specs.generated.ts`, or checks it with `--check`.

### Changed

- `ratio` is a plain string on the video and image tools; each model's own list is checked before any upload or request, and a ratio it does not take is refused with the list it does.
- A last frame is refused, before any request, for a model whose spec takes only a first frame.
- Two rules Runway states in its spec's prose are checked too: `wan3` and `wan3_prime` take only an `auto_` ratio from an image, and `ideogram_4_5` with reference images uses `1024:576`, `576:1024`, `1408:704` and `704:1408` in place of its usual widescreen sizes.

### Fixed

- `generate_sound_effect` stated its cost as 1 credit per 6 seconds; Runway charges 1 credit per second of audio, or 2 credits when no duration is given.

## [0.6.0] - 2026-11-26

### Changed

- Adds Kling 4.0, Seedance 2.5, Nano Banana Pro, GPT Image 2.6 and ElevenLabs v4, from Runway's public docs; never called live, so a wrong one fails for that model only

### Added

- Newer models Runway resells: `kling_4` (Kling 4.0) and `seedance2_5` (Seedance 2.5) for `generate_video_from_image` and `generate_video_from_text`; `gemini_image3_pro` (Nano Banana Pro), `gpt_image_2_6_sunburst` and `gpt_image_2_6_flare` (GPT Image 2.6) for `generate_image`; and `eleven_v4` for `generate_speech`. Their ratios, durations and prices follow Runway's API reference and pricing guide. These models were added from that documentation and have not yet been called against Runway's live API.
- Each new model is sent only the fields Runway documents for it. An option it does not take (for example `seed` with `kling_4`), or a prompt length, seed, reference tag or number of reference images outside its documented limits, is refused with a message naming the model, before any upload or request.
- `gpt_image_2_6_sunburst` and `gpt_image_2_6_flare` take `ratio: "auto"` and up to 16 reference images; `gemini_image3_pro` takes up to 14. The other image models still take at most 3.

### Changed

- The tools' ratio lists now include the new models' ratios. A ratio a model does not take is refused before any request, with the ratios it does take; the existing models take the same ratios as before.
- `generate_video_from_text` accepts prompts up to 26000 characters for `kling_4` and 15000 for `seedance2_5`; the other models still take at most 1000.

### Security

- The connector now reads the host app's bridge settings through the shared hardened reader, which refuses a symlinked, oversized or malformed settings file and never follows a redirect off the local machine.
- A failed request to the host app during `configure_runway_api_key` no longer puts the underlying network error text in the result.
- `configure_runway_api_key` replaces the submitted key with `[REDACTED]` in any warning or error text from the host app before it reaches the result.
- Requests to Runway that fail without a response, signed-URL uploads that fail, successful replies that cannot be read, and any other unexpected error now give fixed text (`NETWORK_ERROR`, `PARSE_ERROR`, `UNEXPECTED_ERROR`) instead of the underlying error message. Timeouts and authentication errors keep their existing codes. The detail goes to stderr with the API key removed.
- Error text from Runway has the configured API key replaced with `[REDACTED]` before it reaches the result.
- The configured API key is removed from every tool result and log line, wherever upstream echoes it.

### Changed

- `configure_runway_api_key` says "configured" rather than "configured!". Without a host app, it now says the key is kept only while the connector is running and has not been saved.
- A network or unreadable-reply error on a request that may have started a generation advises checking Runway for an existing task before submitting it again; on a task status check it advises trying the status check again.

## [0.5.0] - 2026-11-16

### Changed

- Declare file operands (files/readInputs, files/readModes) so Rebel can hand the connector files outside the workspace, e.g. in linked Spaces.

### Changed

- Use per-request canonical paths for local input files when the client negotiates file read modes version 1; preserve standalone restrictions and output-write rules.

### Fixed

- A failed `download_runway_output` with `overwrite: true` now keeps the existing file instead of deleting it.

### Security

- Keep task and voice IDs inside their own request path segment, and refuse `.` and `..`, so a crafted ID cannot point a status check, cancel or delete at another endpoint.
- Files the connector saves (downloaded generated media) are now created readable only by their owner, including a file replaced with `overwrite`.

## [0.4.2] - 2026-11-02

### Changed

- Stop offering veo3, which Runway no longer accepts (veo3.1 and veo3.1_fast remain), and envelope Runway error and task-failure text with the canonical helper.

### Removed

- `veo3` is no longer offered on `generate_video_from_image` and `generate_video_from_text`: Runway's API no longer accepts it for generation. Use `veo3.1` or `veo3.1_fast`.

### Security

- Re-synced the vendored `<untrusted-content>` envelope helper with the canonical copy: attribute-bearing closing tags (`</untrusted-content foo="x">`) and spoofed opening tags inside wrapped text are now neutralised. This applies to custom voice names and descriptions.
- Runway API error text and task failure text (`failure`, `failureCode` on `check_runway_task` and `wait_for_runway_task`) are now wrapped in the envelope before they reach tool output; they were returned raw.

## [0.4.1] - 2026-08-10

### Changed

- Zod length limits on video and voice inputs, salvaged from the adversarial rounds.

## [0.4.0] - 2026-08-05

### Changed

- Replace sunset model IDs with aleph2, add upscale_video, negative_prompt, eleven_v3, voice envelopes, and fail-closed voice validation

### Added
- **runway**: `negative_prompt` parameter on `generate_video_from_text` and `generate_video_from_image` for veo models (`veo3`, `veo3.1`, `veo3.1_fast`) — sent upstream as `negativePrompt` (max 1000 chars); omitted for models that don't support it.
- **runway**: `model` parameter on `generate_speech` with `eleven_v3` support (expressive speech with audio tags like `[laughs]` / `[whispers]`, text up to 5000 chars). `eleven_v3` accepts preset voices only; combining it with a custom voice ID returns a structured `INVALID_INPUT` error.
- **runway**: New `upscale_video` tool — upscale a video (max 30s input) to 720p/1k/2k/4k via the Magnific Video Upscaler (`magnific_video_upscaler_creative`), with optional `creativity`, `sharpen`, `smart_grain`, `flavor`, and `fps_boost` controls. Billed per output frame.

### Security
- **runway**: Envelope user-authored voice `name`/`description` returned by `list_custom_voices` in `<untrusted-content>` wrappers (with close-tag breakout escaping) via the shared `wrapUntrusted` helper, vendored at `src/untrusted-content.ts`, and validate the upstream response with a Zod schema. Previously these attacker-controllable strings reached model-visible output raw.
- **runway**: Make `generate_speech` `voice` validation fail-closed. The field now accepts exactly a known preset name or a UUID custom-voice ID (`z.union([z.enum(VOICE_PRESETS), z.string().uuid()])`); unknown preset-like strings and malformed custom identifiers are rejected at input validation before any upstream request. Previously a `includes('-') && length > 20` heuristic decided the preset-vs-custom branch, so arbitrary strings were forwarded as presets. Combining a custom voice with `eleven_v3` remains a structured `INVALID_INPUT` error.

### Fixed
- **runway**: Replace sunset model identifiers. The Runway API retired `gen3a_turbo` and `gen4_aleph` on 2026-07-30 and requests using them now fail. `generate_video_from_image` no longer offers `gen3a_turbo` (use `gen4_turbo` or `gen4.5` instead), and `generate_video_from_video` now submits with `aleph2` (Aleph 2.0) at 28 credits/sec (56 credit minimum); an optional `reference_image` is sent as a keyframe at second 0.
- **runway**: Enforce the documented `generate_speech` text length limits locally (1000 characters; 5000 for `eleven_v3`) and the `generate_sound_effect` prompt limit (3000 characters) before submitting, instead of relying on the upstream API to reject over-limit input.

## [0.3.2] - 2026-05-14
### Added
- **registry**: Cohort A backfill — 12 API-key OSS connectors get server.json + mcpName. fathom, humaans, kling, mixmax, nano-banana, napkin, pandadoc, freshdesk, elevenlabs, retell-ai, runway, talentlms each gain a registry-shaped server.json (validated against registry.modelcontextprotocol.io) and an mcpName field on package.json under the io.github.mindstone namespace.
- **registry**: cohort review fixes + Office REBEL_OFFICE_* → MCP_OFFICE_* rename + browser-automation mcpName.

### Fixed
- **runway**: sandbox local-file media inputs under RUNWAY_ALLOWED_ROOT (M2.2)
- **runway**: sandbox download_runway_output writes under RUNWAY_DOWNLOAD_ROOT (M2.3)
- **runway**: block SSRF-via-redirect in download_runway_output (M2.4)
- **runway**: refuse non-regular-file existing download targets (M2-fix-2)
- **ci**: Add npm overrides for fast-uri, hono, ip-address across all connectors.

### Changed
- Republished under the `@mindstone` npm scope. The legacy `@mindstone-engineering/mcp-server-*` package on this version line will be deprecated as part of the FOX-3319 scope migration; see [MIGRATION.md](../../MIGRATION.md) for the procedure consumers should follow.

## [0.3.1] - 2026-04-29

### Added
- **runway**: Add RUNWAY_UPLOAD_TIMEOUT_MS for signed-URL upload leg of uploadEphemeral. Stage B follow-up to e1cf9d2 — closes the only bare fetch left in the connector after Stage A.

### Fixed
- **runway**: Apply cohort sweep — read SERVER_VERSION from package.json (createRequire), add destructiveHint:true to mutating tools, add openWorldHint:true to remote-API tools (false on configure_*). Bump to 0.3.1. Mirrors retell-ai 92c9a40 fix to prevent SERVER_VERSION drift and align tool annotations across the cohort.

### Security
- **deps**: Bump vulnerable transitive deps to patched versions across all connectors. Resolves 52 dependabot moderate-severity alerts (27 hono, 22 postcss, 1 each @hono/node-server, esbuild, uuid).

## [0.3.0] - 2026-04-21

### Added
- **connectors**: Harden request timeouts across 4 long-running generation connectors. Follows nano-banana-v0.3.0 (139d488) — same hard-coded 30s timeout class of bug applies to polling-style generation APIs.

## [0.2.0] - 2026-04-11

### Fixed
- **batch3**: fix 4 blocking scrutiny issues for runway, workday, quickbooks
- **bridge**: clean brand references from batch2 connectors
- **oss**: standardize mock API key patterns in elevenlabs and runway test fixtures
- **ci**: add npm audit step, fix QBOQL injection, add validateHostname, standardize mock keys

## [0.1.0] - 2026-04-09

### Added
- **runway**: externalize Runway MCP connector to standalone package


