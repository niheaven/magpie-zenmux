import assert from "node:assert/strict";
import { test } from "node:test";
import { createCatalog, mergeDirectory } from "../src/catalog.mjs";
import { createReader } from "../src/http.mjs";
import { DIRECTORY_TTL_MS } from "../src/constants.mjs";
import { catalogRoutes, chatEntry, network, wrap } from "./helpers.mjs";

const URLS = {
  models: "https://z.test/api/v1/models",
  vertexModels: "https://z.test/api/vertex-ai/v1beta/models",
  catalog: "https://z.test/api/frontend/model/available/list",
  plans: "https://z.test/api/subscription/public/get_all_plans",
  modelsDev: "https://models.test/api.json",
};

const detail = (slug, extra = {}) => ({
  slug,
  name: "Display: " + slug,
  input_modalities: ["text", "image"],
  output_modalities: ["text"],
  context_length: 200_000,
  max_completion_tokens: 64_000,
  supports_reasoning: 1,
  suitable_api: "responses,chat.completions",
  pricing_prompt: "1",
  pricing_completion: "2",
  pricing_discount: 0.5,
  endpoints: [{ suitable_api: "gemini", pricing_discount: 0.8 }],
  ...extra,
});

test("mergeDirectory puts the frontend catalogue first and falls back to live fields", () => {
  const live = [
    chatEntry("openai/gpt-5.5", {
      display_name: "GPT-5.5",
      context_length: 1_000_000,
      max_tokens: 32_000,
      capabilities: { reasoning: true },
      pricings: { prompt: [{ value: 1, unit: "perMTokens", currency: "USD" }] },
    }),
    chatEntry("unknown/no-detail", { display_name: "Live Only", context_length: 8_000, max_tokens: 4_000 }),
    chatEntry("partial/detail", { context_length: 99_000, max_tokens: 12_000 }),
  ];
  const merged = mergeDirectory(live, [
    detail("openai/gpt-5.5"),
    detail("gone/model", { deleted: true }),
    detail("partial/detail", { context_length: undefined, max_completion_tokens: 0 }),
  ]);
  assert.equal(merged.length, 3);
  const gpt = merged[0];
  assert.equal(gpt.display_name, "Display: openai/gpt-5.5");
  assert.equal(gpt.context_length, 200_000);
  assert.equal(gpt.max_tokens, 64_000);
  assert.equal(gpt.reasoning, true);
  assert.deepEqual(gpt.supported_apis, ["responses", "chat.completions", "gemini"]);
  assert.equal(gpt.discount, 0.5);
  assert.equal(gpt.flat_prices.prompt, "1");
  assert.equal(merged[1].id, "unknown/no-detail");
  assert.equal(merged[1].display_name, "Live Only");
  assert.equal(merged[1].context_length, 8_000);
  assert.deepEqual(merged[1].supported_apis, []);
  assert.equal(merged[1].discount, 1);
  assert.equal(merged[2].context_length, 99_000);
  assert.equal(merged[2].max_tokens, 12_000);
});

test("endpoint suitable_api and adapter api names are merged alongside suitable_api", () => {
  const merged = mergeDirectory(
    [chatEntry("deepseek/deepseek-v4.1-flash")],
    [
      detail("deepseek/deepseek-v4.1-flash", {
        suitable_api: "chat.completions",
        endpoints: [
          { adapters: [{ api: "responses" }] },
          { adapters: [{ api: "messages" }] },
          { suitable_api: "chat.completions", adapters: [{ api: "chat.completions" }] },
        ],
      }),
    ],
  );
  assert.deepEqual(merged[0].supported_apis, ["chat.completions", "responses", "messages"]);
});

test("web search support is read from live pricings or frontend pricing", () => {
  const merged = mergeDirectory(
    [
      chatEntry("openai/gpt-5.5", {
        pricings: { web_search: [{ value: 0.01, unit: "perCount", currency: "USD" }] },
      }),
      chatEntry("z-ai/glm-5.4"),
      chatEntry("vendor/plain"),
    ],
    [
      detail("z-ai/glm-5.4", { pricing_web_search: "0.01" }),
      detail("vendor/plain", { pricing_web_search: "0" }),
    ],
  );
  assert.equal(merged[0].web_search, true);
  assert.equal(merged[1].web_search, true);
  assert.equal(merged[2].web_search, false);
});

test("free models are detected from isFree or zero base prices", () => {
  const merged = mergeDirectory(
    [
      chatEntry("z-ai/glm-4.7-flash-free", {
        pricings: {
          prompt: [{ value: 0, unit: "perMTokens", currency: "USD" }],
          completion: [{ value: 0, unit: "perMTokens", currency: "USD" }],
        },
      }),
      chatEntry("z-ai/glm-4.6v-flash-free", { pricings: {} }),
      chatEntry("deepseek/deepseek-v4.1-flash", {
        pricings: {
          prompt: [{ value: 0.15, unit: "perMTokens", currency: "USD" }],
          completion: [{ value: 0.6, unit: "perMTokens", currency: "USD" }],
        },
      }),
      chatEntry("vendor/undetailed"),
    ],
    [
      detail("z-ai/glm-4.6v-flash-free", { isFree: true }),
      detail("deepseek/deepseek-v4.1-flash", { isFree: false }),
    ],
  );
  assert.equal(merged[0].free, true);
  assert.equal(merged[1].free, true);
  assert.equal(merged[2].free, false);
  assert.equal(merged[3].free, false);
});

test("details-only visible models are listed and hidden or deleted ones are dropped", () => {
  const merged = mergeDirectory(
    [chatEntry("a/b", { output_modalities: ["text"] })],
    [
      detail("a/b", { deleted: true }),
      detail("bytedance/doubao-seed-audio-1.5", {
        output_modalities: ["audio", "video"],
        suitable_api: "audio.generations",
        endpoints: [],
        visible: 1,
        deleted: 0,
        pricing_prompt: "0.001",
        pricing_completion: "0",
      }),
      detail("typesafe/jev-1.14", {
        output_modalities: ["decisions"],
        suitable_api: "systemone",
        endpoints: [],
        visible: 1,
        deleted: 0,
      }),
      detail("hidden/model", { visible: 0 }),
      detail("gone/numeric", { deleted: 1 }),
    ],
  );
  assert.deepEqual(merged.map((model) => model.id), ["bytedance/doubao-seed-audio-1.5", "typesafe/jev-1.14"]);
  assert.deepEqual(merged[0].outputs, ["audio", "video"]);
  assert.deepEqual(merged[0].supported_apis, ["audio.generations"]);
  assert.deepEqual(merged[1].outputs, ["decisions"]);
  assert.deepEqual(merged[1].supported_apis, ["systemone"]);
});

test("a hidden frontend entry hides a live model too", () => {
  const merged = mergeDirectory([chatEntry("hidden/live")], [detail("hidden/live", { visible: 0 })]);
  assert.deepEqual(merged, []);
});

test("numeric detail flags count: deleted and isFree", () => {
  const merged = mergeDirectory([], [
    detail("gone/numeric", { deleted: 1, suitable_api: "" }),
    detail("free/numeric", { isFree: 1, suitable_api: "", output_modalities: ["text"] }),
  ]);
  assert.deepEqual(merged.map((model) => model.id), ["free/numeric"]);
  assert.equal(merged[0].free, true);
});

test("directory tolerates a failing frontend catalogue", async (t) => {
  const calls = network(t, {
    "/api/v1/models": { data: [chatEntry("deepseek/deepseek-v4.1-flash")] },
    "/api/vertex-ai/v1beta/models": { models: [] },
    "/api/frontend/model/available/list": () => new Response("down", { status: 503 }),
    "/api.json": { zenmux: { models: {} } },
  });
  const read = createReader();
  const catalog = createCatalog({ read, urls: URLS });
  const entries = await catalog.directory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "deepseek/deepseek-v4.1-flash");
  assert.equal(calls.filter((call) => call.url.pathname === "/api/v1/models").length, 1);
});

test("directory merges Vertex-only models and keeps the OpenAI list first", async (t) => {
  const live = chatEntry("openai/same-model");
  network(t, {
    "/api/v1/models": { data: [live] },
    "/api/vertex-ai/v1beta/models": {
      models: [
        {
          name: "openai/same-model",
          displayName: "Vertex copy",
          inputModalities: ["text"],
          outputModalities: ["text"],
          inputTokenLimit: 1,
          outputTokenLimit: 1,
        },
        {
          name: "qwen/qwen-image-3.0",
          displayName: "Qwen: Qwen-Image-3.0",
          inputModalities: ["text", "image"],
          outputModalities: ["image"],
          inputTokenLimit: 1000,
          outputTokenLimit: 0,
          pricings: { image: [{ value: 0.03, unit: "perCount", currency: "USD" }] },
        },
      ],
    },
    "/api/frontend/model/available/list": wrap([
      { slug: "qwen/qwen-image-3.0", suitable_api: "imagen", output_modalities: ["image"], publish_time: "2026-08-05" },
    ]),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  const entries = await catalog.directory();
  assert.deepEqual(entries.map((entry) => entry.id), ["openai/same-model", "qwen/qwen-image-3.0"]);
  assert.equal(entries[0].display_name, live.display_name);
  assert.equal(entries[1].display_name, "Qwen: Qwen-Image-3.0");
  assert.deepEqual(entries[1].inputs, ["text", "image"]);
  assert.deepEqual(entries[1].outputs, ["image"]);
  assert.deepEqual(entries[1].supported_apis, ["imagen"]);
  assert.equal(entries[1].context_length, 1000);
  assert.equal(entries[1].publish_time, "2026-08-05");
});

test("directory tolerates a failing Vertex model list", async (t) => {
  network(t, {
    "/api/v1/models": { data: [chatEntry("deepseek/deepseek-v4.1-flash")] },
    "/api/vertex-ai/v1beta/models": () => new Response("down", { status: 503 }),
    "/api/frontend/model/available/list": wrap([]),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  const entries = await catalog.directory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "deepseek/deepseek-v4.1-flash");
});

test("directory requires a successful first live list", async (t) => {
  network(t, {
    ...catalogRoutes({ details: [detail("frontend/only")] }),
    "/api/v1/models": () => new Response("down", { status: 503 }),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  await assert.rejects(catalog.directory(), /model list.*503/i);
  assert.equal(catalog.peek(), undefined);
});

test("directory refreshes each source independently and accepts empty replacements", async (t) => {
  let now = 0;
  const down = () => new Response("down", { status: 503 });
  const routes = catalogRoutes({
    models: [chatEntry("live/hidden"), chatEntry("live/old")],
    vertexModels: [{ name: "vertex/only" }],
    details: [detail("live/hidden", { visible: 0 }), detail("frontend/only")],
  });
  network(t, routes);
  const catalog = createCatalog({ read: createReader({ now: () => now }), urls: URLS });
  async function refresh() {
    now += DIRECTORY_TTL_MS;
    return (await catalog.directory()).map((model) => model.id);
  }
  assert.deepEqual(await refresh(), ["live/old", "vertex/only", "frontend/only"]);

  routes["/api/frontend/model/available/list"] = down;
  routes["/api/vertex-ai/v1beta/models"] = down;
  routes["/api/v1/models"] = wrap([chatEntry("live/hidden"), chatEntry("live/new")]);
  assert.deepEqual(await refresh(), ["live/new", "vertex/only", "frontend/only"]);

  routes["/api/v1/models"] = down;
  routes["/api/frontend/model/available/list"] = wrap([]);
  routes["/api/vertex-ai/v1beta/models"] = { models: [] };
  assert.deepEqual(await refresh(), ["live/hidden", "live/new"]);

  routes["/api/v1/models"] = wrap([]);
  routes["/api/frontend/model/available/list"] = down;
  routes["/api/vertex-ai/v1beta/models"] = down;
  assert.deepEqual(await refresh(), []);
  assert.deepEqual(catalog.peek(), []);
});

test("directory caches its reads and keeps the last listing when refreshed", async (t) => {
  const calls = network(t, {
    "/api/v1/models": { data: [chatEntry("a/b")] },
    "/api/vertex-ai/v1beta/models": { models: [] },
    "/api/frontend/model/available/list": wrap([]),
    "/api.json": { zenmux: { models: {} } },
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  const first = await catalog.directory();
  const second = await catalog.directory();
  assert.deepEqual(first, second);
  assert.equal(calls.filter((call) => call.url.pathname === "/api/v1/models").length, 1);
  assert.deepEqual(catalog.peek(), second);
});

test("metadata tolerates models.dev failures and returns an empty map", async (t) => {
  network(t, {
    "/api.json": () => new Response("down", { status: 500 }),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  assert.deepEqual(await catalog.metadata(), {});
});

test("metadata keys models by zenmux id, with vendor entries as the fallback", async (t) => {
  network(t, {
    "/api.json": {
      zenmux: { models: { "openai/b": { id: "openai/b", reasoning_options: [] } } },
      openai: {
        models: {
          b: { id: "b", tool_call: false },
          fresh: { id: "fresh", tool_call: true },
        },
      },
      xai: { models: { "grok-new": { id: "grok-new" } } },
    },
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  assert.deepEqual(await catalog.metadata(), {
    "openai/b": { id: "openai/b", reasoning_options: [] },
    "openai/fresh": { id: "fresh", tool_call: true },
    "x-ai/grok-new": { id: "grok-new" },
  });
});

test("a failed metadata read is not retried immediately", async () => {
  let reads = 0;
  const catalog = createCatalog({
    read: async () => {
      reads++;
      throw new Error("down");
    },
    urls: URLS,
  });
  assert.deepEqual(await catalog.metadata(), {});
  assert.deepEqual(await catalog.metadata(), {});
  assert.equal(reads, 1);
});

test("metadata does not block a listing longer than its wait budget", async () => {
  let release;
  const read = () => new Promise((resolve) => {
    release = () => resolve({ "a/b": { id: "a/b" } });
  });
  const catalog = createCatalog({ read, urls: URLS });
  const started = Date.now();
  const first = await catalog.metadata({ waitMs: 20 });
  assert.deepEqual(first, {});
  assert.ok(Date.now() - started < 1000);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(await catalog.metadata({ waitMs: 0 }), { "a/b": { id: "a/b" } });
});

test("plans are read anonymously and cached", async (t) => {
  const calls = network(t, {
    "/api/subscription/public/get_all_plans": wrap([{ planKey: "pro", models: [] }]),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  const plans = await catalog.plans();
  assert.equal(plans.length, 1);
  await catalog.plans();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), null);
});

test("plans propagate a failure when nothing was read before", async (t) => {
  network(t, {
    "/api/subscription/public/get_all_plans": () => new Response("down", { status: 503 }),
  });
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  await assert.rejects(catalog.plans(), /plan catalog.*503/i);
});
