# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.4] - 2026-12-22

### Added

- Declare native Responses compaction (`provider.compaction = true`, Magpie ≥ v0.1.6896): Codex's `compaction_trigger` reaches ZenMux and sealed `compaction` items come back for `openai/*` models (verified against the live API 2026-12-22); other models refuse and Magpie falls back to its own summary.
- Reusing the account's saved Management API key on **Sign in again** (Magpie ≥ v0.1.6869 `ctx.account`): leaving the prompt blank keeps it, a typed key replaces it.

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
