# Architecture and development notes

Internal notes for maintaining `magpie-zenmux`. User-facing setup belongs in the [README](../README.md).

## Module map

| Area | Files | Responsibility |
| --- | --- | --- |
| Entry | `index.mjs`, `src/constants.mjs` | Magpie hooks (`config`, `provider.models`, `auth`, `usage`, `action`), option wiring, warm-up controller, card actions. `PLANS` is the single source for plan names, key prefixes and Magpie quota kinds. |
| Auth | `src/authentication.mjs` | API-key prefix validation (`planOfKey`), inference key retrieval, optional Management key resolution, sign-in prompts and `authorize`. |
| Catalog and models | `src/catalog.mjs`, `src/models.mjs`, `src/pricing.mjs` | Merge ZenMux frontend catalog with OpenAI/Vertex live lists, optional models.dev metadata; map protocol, capabilities, prices, tags, `also`, `searchTool` and Builder tier filtering. |
| Options and HTTP | `src/options.mjs`, `src/http.mjs`, `src/validation.mjs` | Origin parsing, provider preferences, endpoint derivation, cached JSON reads, rate-limit cooldown and response validation. |
| Transport and routing | `src/transport.mjs`, `src/routing.mjs` | Rewrite/translate requests on the way to ZenMux, validate target origins/paths, attach auth headers, and handle Gemini, video and System One routes. |
| Media and protocol helpers | `src/images.mjs`, `src/videos.mjs`, `src/audio.mjs`, `src/decisions.mjs`, `src/rerank.mjs`, `src/errors.mjs` | OpenAI Images/Imagen/Gemini image translation, video task lifecycle, speech/transcription and Bytedance audio generation, System One/decisions translation, rerank bodies and upstream error/stream normalization. |
| Usage | `src/usage.mjs` | Parse Management API subscription detail, PAYG balance, cost/usage statistics; build Builder/PAYG cards and display windows. |
| Warm-up | `src/warmup.mjs`, `src/warmup-loop.mjs` | Pure window/day scheduling logic plus the background controller that reads `plugin-auth.json`, persists hashed state in `zenmux-warmup.json`, sends warm-up requests and reports usage. |
| Settings panel | `ui/settings.html`, `ui/settings.js`, `ui/settings.css` | Sandboxed `magpie.panels` `settings` panel editing the plugin-level `plugins.json` options through `magpie.options.get()` / `set()`; no network access, no provider options. |

Keep `tests/helpers.mjs` as the shared network mock (`network`, `catalogRoutes`, `plan`, `wrap`); tests must not reach the real network.

## Main flows

1. **Sign-in and plan selection** — `signInMethod()` asks for the ZenMux API key first and optional Management key second. `planOfKey` recognizes `sk-subs-` / `sk-ss-v1-` as Builder and `sk-payg-` / `sk-ai-v1-` as PAYG. `authorize` stores `metadata.plan`; `zenmuxAuth` re-derives the plan on every use so a missing Management key only hides usage reads, not inference.
2. **Model listing** — `createCatalog` fetches `/api/v1/models`, `/api/vertex-ai/v1beta/models` and `/api/frontend/model/available/list`, merges them with `mergeDirectory`, and adds models.dev metadata when available. Each source retains its last successful list in memory across failed refreshes. A successful empty list replaces the previous one. `buildModels` applies the Builder tier filter (`allowedModels`). Protocol choice comes from ZenMux's catalog first, then `preferredProtocol`; chat models expose other protocols through `also` AI SDK package names.
3. **Request path** — `createLoader` gets the auth key via `inferenceKey`, validates the origin/path, relays protocol-shaped requests through `transport.mjs`, and applies provider-level `routing`/`fallback` only on Chat Completions and Responses. Model IDs are rewritten between the plugin's local alias form (for example `<slug>-transcribe`) and ZenMux slugs where needed.
4. **Usage cards** — `auth.usage` reads the balance/subscription endpoint and cost statistics. Builder cards expose 5-hour and 7-day windows. Magpie formats counts from `amount` and `limit`, so separate `aside` rows show `remaining_flows` and `used_value_usd` without affecting routing. Magpie’s account details render these rows. Compact ring cards can omit them. PAYG cards expose a wallet window. Both plans can show Today and This month statistics. `withCardAction` adds Top up, Manage subscription and the confirmed Builder warm-up action only when `magpie.cardActions === true`.
5. **Auto warm-up** — `createWarmupController` polls `plugin-auth.json` for Builder accounts, uses `warmup.mjs` to decide whether an idle window resets, sends a short `openai/gpt-5-nano` request (or fallback model), and atomically updates `zenmux-warmup.json`. Account state keys use a SHA-256 prefix of the Management key; no keys are stored in this state file.

## Magpie plugin contracts and invariants

- Provider config sets `website`, `npm`, `api`, `decide`, `deferredTools`, `compaction`, optional `passthrough`, and `provider.models`. `compaction = true` (Magpie ≥ v0.1.6896) lets users enable native compaction for Responses. Support varies by model. On 2026-12-22, `openai/gpt-5.1-codex-mini` returned a sealed item and `deepseek/deepseek-v4.1-flash` rejected `compaction_trigger`. Magpie passes the refusal back to the client without generating a local summary. A sealed compaction binds its conversation to the writing vendor, as with built-in providers. `auth` sets `keysUrl`, `maxConcurrency`, options, the sign-in method (whose `authorize` reuses `ctx.account.metadata` management key on Sign in again with Magpie ≥ v0.1.6831), loader, action handler and `usage`. The `chat.headers` hook adds `X-ZenMux-Prompt-Cache: on` for ZenMux requests.
- `auth.usage` returns `kind: "plan"` for Builder and `kind: "balance"` for PAYG (#10794), and a `plan` label. PAYG sends both a top-level `balance` string and a `Balance` wallet window with matching amounts: the window drives Magpie balance routing/zero-balance handling, while the top-level value supports pure-balance JSON/alert consumers. `BalanceRepeated` / `balanceRepeated` deduplicates the displayed value in Magpie's GUI/TUI; `magpie quota` CLI text may show both.
- The PAYG window keeps `family: "ZenMux"` to stay out of Magpie's quota-history curve. Removing it brings back a flat 100%-left wallet line until Magpie fixes #4831.
- The Management key is only used for Management API reads, never inference. Missing/refused usage reads return a card with an error and keep the key prefix plan; a 429 respects `Retry-After` or the configured cooldown.
- All ZenMux endpoints derive from `origin`; requests are refused unless the target origin and inference path match, credentials in URLs are rejected, and redirects are never followed. `modelsDevOrigin` is independently validated and anonymous.
- When Magpie passes `refresh: true` to `provider.models`, bypass successful cache entries for all three ZenMux lists, the Builder plan catalog and the account tier. The lists, tier and plans load in parallel. Concurrent reads still share a request. Partial failures appear in logs and a display-only Model list row so that Magpie can accept the successful sources. The per-key-pair tier fallback lasts up to one plan catalog TTL and never extends a known expiry. Rate-limit cooldowns and the models.dev cache stay in effect. Explicit refreshes allow 2.25 seconds per ZenMux read and wait at most 1.5 seconds for optional metadata within Magpie sync’s eight-second provider budget. A Builder fallback marked `magpie.fellBack` lists chat models only and skips transcription aliases.
- [ZenMux error codes](https://zenmux.ai/docs/guide/advanced/error-codes.html) identify HTTP 402 by `insufficient_credit`, `reject_no_credit` or `quote_exceeded` and HTTP 429 by `rate_limit`. When the matching string code and type arrive before content in an HTTP 200 stream, return the matching HTTP error to Magpie. Preserve `Retry-After` and leave streams with content untouched.
- `catalog.metadata()` waits on models.dev for a bounded budget; its wait timer must stay referenced (no `unref()`), otherwise Node 22's test runner cancels pending tests when the mocked read has no active handles.

## Limits and configured values

- Catalog TTLs live in `src/constants.mjs`: directory 5m, models.dev metadata 30m, plan catalog 30m, usage 5m, today/month statistics 15m, rate-limit cooldown 2m; metadata request timeout 20s.
- Optional statistics have a 1.5-second budget from the start of the usage read. A timeout or HTTP 5xx from `/cost` suppresses further attempts for that URL and key for two minutes. The `/usage` fallback remains available. HTTP 429 still suppresses the fallback.
- `src/catalog.mjs` retries models.dev after 60s following failure. `src/http.mjs` caches at most 64 entries and deduplicates concurrent reads of the same URL+key.
- Builder tier labels map `free`, `starter`/`pro`, `max` and `ultra` in `src/usage.mjs`; Builder tier sets use the tier's `models` plus `timeLimitedModels`.
- Warm-up retries: 3 attempts, 15m base backoff up to 4h; daily warm-up has a 1-hour slack and holds reset warm-up within 5 hours of a configured time.

## Testing and change workflow

```sh
node scripts/check.mjs
node --test tests/*.test.mjs
```

- Run the full suite with Node 22.12+ (CI covers 22/24/26); the catalog wait-timer behavior above is Node-22 sensitive.
- Add model/protocol changes in `src/models.mjs` and cover them in `tests/models.test.mjs`; media translation belongs in its module and `tests/transport.test.mjs` or `tests/videos.test.mjs`.
- Keep tests offline using `network(t, routes)`; never put real keys or account identifiers in fixtures. Use placeholder keys such as `sk-payg-test`.
- README is for users; put implementation details, cache behavior and Magpie integration caveats here instead.