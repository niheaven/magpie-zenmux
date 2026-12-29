# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Mark embedding and rerank models with Magpie's `serves` field so they list under `/v1/models?kind=embedding,rerank` and join route groups of their kind even when the model id shows nothing (Magpie #10417, v0.1.7987).

## [0.1.6] - 2026-12-24

### Added

- Refresh catalogs and Builder entitlements in parallel. Keep the last valid tier per key pair during temporary outages and report partial failures on the usage card.
- Offer a confirmed **Warm up now** action for eligible Builder accounts with Extra Usage off.

### Fixed

- Restore HTTP 402 and 429 for documented ZenMux errors received before streamed content, preserving retry headers.
- Honor Magpie’s explicit model refresh for ZenMux directories and Builder entitlements while respecting rate limits. Cap each ZenMux refresh read at 2.25 seconds and the wait for optional models.dev metadata to 1.5 seconds during explicit refreshes.
- Preserve the transcription language when Magpie sends it as `languages[]`.
- Restrict Builder fallback listings to chat models when the plan catalog cannot supply entitlements. Preserve multimodal chat and omit transcription aliases.

## [0.1.5] - 2026-12-23

### Added

- Show remaining Flows and the USD value of used Flows for each Builder quota window when ZenMux reports them.

### Fixed

- Keep the last successful response from each model catalog when a refresh fails.
- Return the quota or balance without optional statistics if they are still pending 1.5 seconds after the refresh starts.
- Pause retries for two minutes when a cost request times out or returns HTTP 5xx. Request and token counts remain available through the usage API.
- Correct the minimum Magpie version for reusing a Management key on sign-in and clarify that Magpie forwards native compaction errors to the client.

## [0.1.4] - 2026-12-22

### Added

- Declare support for native Responses compaction in Magpie ≥ v0.1.6896. Support varies by model. If ZenMux rejects `compaction_trigger`, Magpie returns the error without generating a local summary.
- Reuse the saved Management API key on **Sign in again** when the prompt is blank. Magpie ≥ v0.1.6831 supplies the existing account through `ctx.account`.

## [0.1.3] - 2026-12-22

### Added

- Add a **ZenMux options** panel under Magpie's **Settings → Plugins** for editing the plugin-level options (origins, passthrough, routing, fallback and warm-up times) with a form instead of JSON. The suggested `package.json` options JSON includes a `_note` pointing to it.

### Removed

- Remove the plugin-level `builder.models` and `payg.models` allowlist options and the matching panel fields; use Magpie's provider and per-account model pickers instead.

## [0.1.2] - 2026-12-21

### Added

- Add npm repository, homepage and issues metadata for GitHub and npm discovery.
- Send `X-ZenMux-Prompt-Cache: on` through Magpie's `chat.headers` hook to enable ZenMux automatic prompt caching for Claude models on Chat Completions and Responses.

## [0.1.1] - 2026-12-21

### Added

- Report the Magpie quota `kind` in `auth.usage`: `plan` for Builder accounts and `balance` for PAYG wallets (Magpie #10794).
- Report the PAYG balance both as the top-level `balance` string and as the routing wallet window, with matching values so Magpie's `BalanceRepeated` / `balanceRepeated` can hide the duplicate in the TUI and GUI.
- Link the provider card to https://zenmux.ai and the Add sheet's API-key field to https://zenmux.ai/platform/api-keys using Magpie's provider `website` and auth `keysUrl` fields.

## [0.1.0] - 2026-12-19

### Added

- ZenMux provider plugin for Magpie with Builder Plan (subscription) and Pay As You Go sign-in, selected from the API key prefix; optional personal Management API key for usage and balance reads.
- Model catalog from the frontend available-models list, enriched by the OpenAI-compatible and Vertex model lists, with models.dev metadata fallback.
- Native protocol routing for Messages, Responses, Chat Completions and Gemini, plus protocol relays through `also`.
- Image generation and editing (Images, Imagen and Gemini routes), video tasks, System One decisions, embeddings, rerank, speech, transcription, and Bytedance audio generation.
- Usage cards for Builder 5-hour/7-day quota windows, PAYG USD wallet balance, and display-only Today/This month usage statistics with cost/usage fallback and rate-limit handling.
- Builder-only options for Extra Usage, 7-day and 5-hour auto warm-up, and scheduled daily warm-up times.
- Plugin options for a configurable ZenMux origin, models.dev origin, model allowlists, provider routing/fallback preferences and passthrough mode.
- Management key format warning and safe request-path allowlisting, redirect rejection, and key-expiry handling.
- Initial unit test suite covering catalog, models, options, HTTP, transport, usage, pricing, videos, warm-up, errors and plugin auth.
