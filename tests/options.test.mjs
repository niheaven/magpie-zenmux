import assert from "node:assert/strict";
import { test } from "node:test";
import { endpoints, loadOptions, parseOrigin, providerPreferences } from "../src/options.mjs";

test("parseOrigin accepts HTTPS origins and loopback HTTP, and rejects paths", () => {
  assert.equal(parseOrigin("https://zenmux.dev", "origin"), "https://zenmux.dev");
  assert.equal(parseOrigin("https://zenmux.dev/", "origin"), "https://zenmux.dev");
  assert.equal(parseOrigin("http://127.0.0.1:3425", "origin"), "http://127.0.0.1:3425");
  assert.equal(parseOrigin("http://localhost:8080", "origin"), "http://localhost:8080");
  for (const bad of [
    "http://zenmux.dev",
    "https://zenmux.dev/api/v1",
    "https://user@zenmux.dev",
    "https://zenmux.dev?x=1",
    "not a url",
  ]) {
    assert.throws(() => parseOrigin(bad, "origin"), /origin must be/);
  }
});

test("endpoints derives every ZenMux path from one origin", () => {
  const urls = endpoints("https://zenmux.dev", "https://models.dev");
  assert.equal(urls.origin, "https://zenmux.dev");
  assert.equal(urls.openai, "https://zenmux.dev/api/v1");
  assert.equal(urls.anthropic, "https://zenmux.dev/api/anthropic/v1");
  assert.equal(urls.vertex, "https://zenmux.dev/api/vertex-ai/v1");
  assert.equal(urls.models, "https://zenmux.dev/api/v1/models");
  assert.equal(urls.vertexModels, "https://zenmux.dev/api/vertex-ai/v1beta/models");
  assert.equal(urls.plans, "https://zenmux.dev/api/subscription/public/get_all_plans");
  assert.equal(urls.subscription, "https://zenmux.dev/api/v1/management/subscription/detail");
  assert.equal(urls.balance, "https://zenmux.dev/api/v1/management/payg/balance");
  assert.equal(urls.usage, "https://zenmux.dev/api/v1/management/usage");
  assert.equal(urls.cost, "https://zenmux.dev/api/v1/management/cost");
  assert.equal(urls.modelsDev, "https://models.dev/api.json");
});

test("loadOptions fills defaults and normalizes values", () => {
  const options = loadOptions();
  assert.equal(options.origin, "https://zenmux.ai");
  assert.equal(options.modelsDevOrigin, "https://models.dev");
  assert.equal(options.builder.models, undefined);
  assert.equal(options.payg.models, undefined);
  assert.deepEqual(options.dailyWarmupTimes, []);

  const set = loadOptions({
    origin: "https://zenmux.dev/",
    modelsDevOrigin: "https://models.example/",
    builder: { models: ["openai/gpt-5.5"] },
    dailyWarmupTimes: ["18:00", "6:05", "06:05", "bad"],
  });
  assert.equal(set.origin, "https://zenmux.dev");
  assert.equal(set.modelsDevOrigin, "https://models.example");
  assert.deepEqual(set.builder.models, ["openai/gpt-5.5"]);
  assert.deepEqual(set.dailyWarmupTimes, ["06:05", "18:00"]);
});

test("routing, fallback and passthrough options validate and map to provider preferences", () => {
  const options = loadOptions({
    routing: { type: "priority", primary_factor: "price" },
    fallback: "google/gemini-2.5-flash-lite",
    passthrough: true,
  });
  assert.deepEqual(options.routing, { type: "priority", primary_factor: "price" });
  assert.equal(options.fallback, "google/gemini-2.5-flash-lite");
  assert.equal(options.passthrough, true);
  assert.deepEqual(providerPreferences(options), {
    routing: { type: "priority", primary_factor: "price" },
    fallback: "google/gemini-2.5-flash-lite",
  });
  assert.equal(providerPreferences(loadOptions()), undefined);

  const order = loadOptions({
    routing: { type: "order", providers: ["anthropic/anthropic_endpoint", "google-vertex/VertexAIAnthropic"] },
  });
  assert.deepEqual(order.routing.providers, ["anthropic/anthropic_endpoint", "google-vertex/VertexAIAnthropic"]);
  assert.equal(loadOptions({ fallback: false }).fallback, "false");

  for (const bad of [
    { routing: "priority" },
    { routing: { type: "fast" } },
    { routing: { type: "priority", extra: 1 } },
    { routing: { type: "order" } },
    { routing: { type: "priority", providers: [] } },
    { routing: { type: "priority", primary_factor: "" } },
    { fallback: "" },
    { fallback: 5 },
    { passthrough: "yes" },
  ]) {
    assert.throws(() => loadOptions(bad));
  }
});

test("loadOptions rejects unknown and malformed options", () => {
  assert.throws(() => loadOptions({ surface: "messages" }), /Unsupported magpie-zenmux option: surface/);
  assert.throws(() => loadOptions({ builder: { models: ["bad id"] } }), /builder\.models/);
  assert.throws(() => loadOptions({ payg: { other: true } }), /Unsupported option: payg\.other/);
  assert.throws(() => loadOptions({ payg: "x" }), /Option "payg" must be an object/);
  assert.throws(() => loadOptions("x"), /Plugin options must be a JSON object/);
  assert.throws(() => loadOptions({ origin: "https://zenmux.dev/api/v1" }), /origin must be/);
});
