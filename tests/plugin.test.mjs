import assert from "node:assert/strict";
import { test } from "node:test";
import { ZenMux } from "../index.mjs";
import { catalogRoutes, chatEntry, network, plan, wrap } from "./helpers.mjs";

const ORIGIN = "https://zenmux.test";
const OPTIONS = { origin: ORIGIN, modelsDevOrigin: ORIGIN };
const MODELS = "/api/v1/models";
const DETAILS = "/api/frontend/model/available/list";
const PLANS = "/api/subscription/public/get_all_plans";
const SUBSCRIPTION = "/api/v1/management/subscription/detail";

test("sign-in asks the ZenMux API key first, then the optional Management key", async () => {
  const { auth } = await ZenMux({}, OPTIONS);
  assert.equal(auth.provider, "zenmux");
  assert.equal(auth.keysUrl, "https://zenmux.ai/platform/api-keys");
  assert.equal(auth.maxConcurrency, 10);
  const [method] = auth.methods;
  assert.equal(method.type, "api");
  assert.equal(typeof method.authorize, "function");
  assert.match(method.label, /ZenMux API key \(sk-subs-… \/ sk-ss-v1-… \/ sk-payg-… \/ sk-ai-v1-…\)/);
  assert.match(method.placeholder, /sk-subs-/);
  assert.equal(method.prompts.length, 2);
  assert.equal(method.prompts[0].key, "apiKey");
  assert.equal(method.prompts[0].type, "password");
  assert.equal(method.prompts[0].validate("sk-payg-test"), null);
  assert.match(method.prompts[0].validate("sk-wrong"), /Expected a ZenMux API key/);
  assert.equal(method.prompts[1].key, "managementKey");
  assert.equal(method.prompts[1].type, "password");
  assert.equal(method.prompts[1].placeholder, "sk-mg-v1-…");
  assert.deepEqual(method.authorize({ apiKey: " sk-payg-test ", managementKey: " mgmt-1 " }), {
    type: "success",
    key: "sk-payg-test",
    metadata: { plan: "Pay As You Go", managementKey: "mgmt-1" },
  });
  assert.deepEqual(method.authorize({ apiKey: "sk-subs-test", managementKey: "" }), {
    type: "success",
    key: "sk-subs-test",
    metadata: { plan: "Builder Plan" },
  });
  assert.equal(method.authorize({ apiKey: "sk-wrong" }).type, "failed");
  assert.equal(auth.options.length, 3);
  assert.ok(auth.options.every((option) => /Builder/.test(option.label)));
});

test("sign in again carries the saved Management key; a typed one replaces it", async () => {
  const { auth } = await ZenMux({}, OPTIONS);
  const [method] = auth.methods;
  const account = {
    type: "api",
    key: "sk-subs-old",
    metadata: { plan: "Builder Plan", managementKey: "mgmt-saved" },
  };
  assert.deepEqual(method.authorize({ apiKey: "sk-subs-new" }, { account }), {
    type: "success",
    key: "sk-subs-new",
    metadata: { plan: "Builder Plan", managementKey: "mgmt-saved" },
  });
  assert.equal(
    method.authorize({ apiKey: "sk-subs-new", managementKey: " mgmt-new " }, { account }).metadata.managementKey,
    "mgmt-new",
  );
  assert.equal(method.authorize({ apiKey: "sk-subs-new" }, {}).metadata.managementKey, undefined);
});

test("chat.headers enables ZenMux prompt caching only for ZenMux models", async () => {
  const hooks = await ZenMux({}, OPTIONS);
  const output = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "zenmux" } }, output);
  assert.equal(output.headers["X-ZenMux-Prompt-Cache"], "on");
  const other = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "openai" } }, other);
  assert.deepEqual(other.headers, {});
});

test("config declares one OpenAI-compatible provider with decision routing, deferred tools and passthrough off by default", async () => {
  const config = {};
  const hooks = await ZenMux({}, OPTIONS);
  await hooks.config(config);
  assert.deepEqual(config.provider.zenmux, {
    name: "ZenMux",
    website: "https://zenmux.ai",
    npm: "@ai-sdk/openai-compatible",
    api: ORIGIN + "/api/v1",
    models: {},
    decide: true,
    deferredTools: true,
    compaction: true,
  });
});

test("passthrough and provider preferences are wired from plugin options", async (t) => {
  const plain = {};
  const defaults = await ZenMux({}, OPTIONS);
  await defaults.config(plain);
  assert.equal(plain.provider.zenmux.passthrough, undefined);

  const hooked = {};
  const options = {
    ...OPTIONS,
    passthrough: true,
    routing: { type: "priority", primary_factor: "throughput" },
    fallback: "google/gemini-2.5-flash-lite",
  };
  const hooks = await ZenMux({}, options);
  await hooks.config(hooked);
  assert.equal(hooked.provider.zenmux.passthrough, true);

  const calls = network(t, {
    "/api/v1/responses": () => Response.json({ ok: true }),
  });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-payg-test" }));
  const response = await loader.fetch(ORIGIN + "/api/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "openai/gpt-5.5", input: "hi" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await calls[0].request.json()).provider, {
    routing: { type: "priority", primary_factor: "throughput" },
    fallback: "google/gemini-2.5-flash-lite",
  });
});

test("PAYG lists chat models with native protocols, prices and metadata variants", async (t) => {
  const models = [
    chatEntry("deepseek/deepseek-v4.1-flash", {
      input_modalities: ["image", "text"],
      context_length: 1_000_000,
      max_tokens: 384_000,
      capabilities: { reasoning: true },
      pricings: {
        prompt: [
          { value: 0.075, unit: "perMTokens", currency: "USD" },
          { value: 0.15, unit: "perMTokens", currency: "USD" },
        ],
        completion: [{ value: 0.3, unit: "perMTokens", currency: "USD" }],
        input_cache_read: [{ value: 0.0015, unit: "perMTokens", currency: "USD" }],
      },
    }),
    chatEntry("anthropic/claude-opus-5.5"),
    chatEntry("openai/gpt-5.5"),
    chatEntry("google/gemini-3.8-flash", { output_modalities: ["text"] }),
  ];
  const calls = network(
    t,
    catalogRoutes({
      models,
      details: [
        { slug: "deepseek/deepseek-v4.1-flash", suitable_api: "chat.completions,responses" },
        { slug: "anthropic/claude-opus-5.5", suitable_api: "messages,chat.completions" },
        { slug: "openai/gpt-5.5", suitable_api: "responses,chat.completions" },
        { slug: "google/gemini-3.8-flash", suitable_api: "gemini,chat.completions" },
      ],
      modelsDev: {
        "deepseek/deepseek-v4.1-flash": {
          id: "deepseek/deepseek-v4.1-flash",
          reasoning: true,
          interleaved: { field: "reasoning_content" },
          reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        },
      },
    }),
  );
  const { provider } = await ZenMux({}, OPTIONS);
  const listed = await provider.models({ models: {} }, { auth: { type: "api", key: "sk-payg-test" } });
  assert.deepEqual(Object.keys(listed).sort(), [
    "anthropic/claude-opus-5.5",
    "deepseek/deepseek-v4.1-flash",
    "google/gemini-3.8-flash",
    "openai/gpt-5.5",
  ]);
  assert.deepEqual(listed["deepseek/deepseek-v4.1-flash"].api, {
    id: "deepseek/deepseek-v4.1-flash",
    npm: "@ai-sdk/openai",
    url: ORIGIN + "/api/v1",
  });
  assert.equal(listed["anthropic/claude-opus-5.5"].api.npm, "@ai-sdk/anthropic");
  assert.equal(listed["openai/gpt-5.5"].api.npm, "@ai-sdk/openai");
  assert.equal(listed["google/gemini-3.8-flash"].api.npm, "@ai-sdk/google");
  const ds = listed["deepseek/deepseek-v4.1-flash"];
  assert.deepEqual(ds.cost, { input: 0.075, output: 0.3, cache: { read: 0.0015, write: 0 } });
  assert.equal(ds.limit.context, 1_000_000);
  assert.equal(ds.limit.output, 384_000);
  assert.deepEqual(ds.variants, { low: {}, high: {}, max: {} });
  assert.deepEqual(ds.capabilities.interleaved, { field: "reasoning_content" });
  assert.equal(listed[Symbol.for("magpie.fellBack")], undefined);
  assert.ok(calls.every((call) => call.url.origin === ORIGIN));
  assert.ok(calls.every((call) => call.headers.get("authorization") === null));
});

test("Builder filters models to the account's tier including limited models", async (t) => {
  const previousEnv = process.env.ZENMUX_MANAGEMENT_API_KEY;
  delete process.env.ZENMUX_MANAGEMENT_API_KEY;
  t.after(() => {
    if (previousEnv !== undefined) process.env.ZENMUX_MANAGEMENT_API_KEY = previousEnv;
  });
  const ids = ["openai/gpt-5.5", "anthropic/claude-opus-5.5", "google/gemini-3.8-flash", "vendor/payg-only"];
  const [gpt, claude, gemini, paygOnly] = ids;
  network(
    t,
    catalogRoutes({
      models: ids.map((id) => chatEntry(id)),
      details: ids.map((slug) => ({ slug, suitable_api: "responses,chat.completions" })),
      plans: [
        plan("pro", [gpt], [claude]),
        plan("starter", [gpt]),
        plan("max", [gpt, gemini]),
        plan("ultra", [gpt, claude, gemini]),
      ],
      modelsDev: {},
    }),
  );
  const routes = {
    [SUBSCRIPTION]: wrap({
      plan: { tier: "pro", expires_at: "2030-03-01T00:00:00Z" },
      account_status: "healthy",
      quota_5_hour: { max_flows: 100, used_flows: 0, usage_percentage: 0, resets_at: null, remaining_resets: 0 },
      quota_7_day: { max_flows: 1000, used_flows: 0, usage_percentage: 0, resets_at: null },
    }),
  };
  // Extend the active network with the subscription route.
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === SUBSCRIPTION) return Response.json(routes[SUBSCRIPTION]);
    return previousFetch(input, options);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const { provider } = await ZenMux({}, OPTIONS);
  const tiered = await provider.models(
    {},
    { auth: { type: "api", key: "sk-subs-test", metadata: { managementKey: "mgmt" } } },
  );
  assert.deepEqual(Object.keys(tiered).sort(), [claude, gpt].sort());
  assert.equal(tiered[gpt].api.npm, "@ai-sdk/openai");

  const untiered = await provider.models({}, { auth: { type: "api", key: "sk-subs-test" } });
  assert.deepEqual(Object.keys(untiered), [gpt]);
  assert.deepEqual(await provider.models({}, {}), {});
});

test("Magpie refresh reloads ZenMux lists and the Builder tier while ordinary listings reuse them", async (t) => {
  const routes = catalogRoutes({ models: [chatEntry("x/old")], plans: [plan("pro", ["x/old"])] });
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "pro" } });
  const calls = network(t, routes);
  const { provider } = await ZenMux({}, OPTIONS);
  const auth = { type: "api", key: "sk-subs-test", metadata: { managementKey: "mgmt" } };
  const list = async (refresh) => Object.keys(await provider.models({}, { auth, refresh })).sort();
  assert.deepEqual(await list(), ["x/old"]);
  routes[MODELS] = wrap([chatEntry("x/new")]);
  routes[DETAILS] = wrap([{ slug: "x/extra", output_modalities: ["text"], suitable_api: "responses" }]);
  routes["/api/vertex-ai/v1beta/models"] = { models: [{ name: "x/vertex", outputModalities: ["text"] }] };
  routes[PLANS] = wrap([plan("pro", []), plan("max", ["x/new", "x/extra", "x/vertex"])]);
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "max" } });
  assert.deepEqual(await list(), ["x/old"]);
  const expected = ["x/extra", "x/new", "x/vertex"];
  assert.deepEqual(await list(true), expected);
  assert.deepEqual(await list(), expected);
  for (const path of Object.keys(routes)) {
    assert.equal(calls.filter(({ url }) => url.pathname === path).length, path === "/api.json" ? 1 : 2, path);
  }
});

test("refresh keeps the last frontend catalogue when it fails and recovers on a later refresh", async (t) => {
  const routes = catalogRoutes({
    models: [chatEntry("x/base")],
    details: [{ slug: "x/extra", output_modalities: ["text"], suitable_api: "responses" }],
  });
  const calls = network(t, routes);
  const { provider } = await ZenMux({}, OPTIONS);
  const auth = { type: "api", key: "sk-payg-test" };
  const list = async (refresh) => Object.keys(await provider.models({}, { auth, refresh })).sort();
  assert.deepEqual(await list(), ["x/base", "x/extra"]);
  routes[DETAILS] = () => new Response("down", { status: 503 });
  assert.deepEqual(await list(true), ["x/base", "x/extra"]);
  routes[DETAILS] = wrap([{ slug: "x/fresh", output_modalities: ["text"], suitable_api: "responses" }]);
  assert.deepEqual(await list(true), ["x/base", "x/fresh"]);
  assert.equal(calls.filter(({ url }) => url.pathname === DETAILS).length, 3);
});

test("Builder falls back to every text model when the plan catalogue is unavailable", async (t) => {
  network(t, {
    ...catalogRoutes({
      models: [
        chatEntry("openai/gpt-5.5", { output_modalities: ["text", "image"], supported_apis: ["responses", "audio.transcriptions"] }),
        chatEntry("deepseek/deepseek-v4.1-flash"),
        chatEntry("x/draw", { output_modalities: ["image"], supported_apis: ["images"] }),
        chatEntry("x/video", { output_modalities: ["video"], supported_apis: ["videos"] }),
        chatEntry("x/decision", { output_modalities: ["decisions"] }),
        chatEntry("x/asr", { supported_apis: ["audio.transcriptions"] }),
      ],
      modelsDev: {},
    }),
    [PLANS]: () => new Response("down", { status: 503 }),
  });
  const { provider } = await ZenMux({}, OPTIONS);
  const listed = await provider.models({}, { auth: { type: "api", key: "sk-subs-test" } });
  assert.deepEqual(Object.keys(listed).sort(), ["deepseek/deepseek-v4.1-flash", "openai/gpt-5.5"]);
  assert.equal(listed[Symbol.for("magpie.fellBack")], true);
  assert.match(listed[Symbol.for("magpie.fellBackWhy")], /plan catalog is unavailable/);
  const payg = await provider.models({}, { auth: { type: "api", key: "sk-payg-test" } });
  assert.ok(payg["x/draw"] && payg["x/video"] && payg["x/decision"] && payg["openai/gpt-5.5-transcribe"]);
});

test("an incomplete Builder plan catalogue falls back to chat models only", async (t) => {
  network(t, {
    [SUBSCRIPTION]: wrap({ plan: { tier: "max" } }),
    ...catalogRoutes({
      models: [
        chatEntry("x/chat"),
        chatEntry("x/draw", { output_modalities: ["image"], supported_apis: ["images"] }),
        chatEntry("x/decision", { output_modalities: ["decisions"] }),
        chatEntry("x/voice", { output_modalities: ["text", "audio"], supported_apis: ["responses", "audio.transcriptions"] }),
      ],
      plans: [plan("pro", ["x/chat"])],
      modelsDev: {},
    }),
  });
  const { provider } = await ZenMux({}, OPTIONS);
  const listed = await provider.models({}, { auth: { type: "api", key: "sk-subs-test", metadata: { managementKey: "test" } } });
  assert.deepEqual(Object.keys(listed).sort(), ["x/chat", "x/voice"]);
  assert.equal(listed["x/voice-transcribe"], undefined);
  assert.equal(listed[Symbol.for("magpie.fellBack")], true);
  assert.match(listed[Symbol.for("magpie.fellBackWhy")], /complete Builder tiers/);
});

test("a slow models.dev read leaves time for ZenMux during Magpie sync", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  network(t, {
    ...catalogRoutes({ models: [chatEntry("x/chat")] }),
    "/api.json": () => pending.promise,
  });
  const { provider } = await ZenMux({}, OPTIONS);
  const auth = { type: "api", key: "sk-payg-test" };
  const listing = provider.models({}, { auth, refresh: true });
  await new Promise(setImmediate);
  t.mock.timers.tick(1_500);
  await new Promise(setImmediate);
  const result = await Promise.race([listing, null]);
  pending.resolve(Response.json({}));
  assert.ok(result?.["x/chat"]);
});

test("a missing models.dev catalogue does not stop model listing", async (t) => {
  network(t, {
    [MODELS]: { data: [chatEntry("deepseek/deepseek-v4.1-flash")] },
    [DETAILS]: wrap([]),
    "/api.json": () => new Response("down", { status: 502 }),
  });
  const { provider } = await ZenMux({}, OPTIONS);
  const listed = await provider.models({}, { auth: { type: "api", key: "sk-payg-test" } });
  assert.deepEqual(Object.keys(listed), ["deepseek/deepseek-v4.1-flash"]);
});

test("Builder starts all reads together, isolates cached tiers and clears warnings on recovery", async (t) => {
  const gate = Promise.withResolvers();
  const routes = catalogRoutes({
    models: [chatEntry("x/base"), chatEntry("x/max")],
    plans: [plan("pro", ["x/base"]), plan("max", ["x/base", "x/max"]), plan("ultra", ["x/base", "x/max"])],
  });
  routes[DETAILS] = () => gate.promise;
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "max" } });
  const calls = network(t, routes);
  const { provider, auth } = await ZenMux({}, OPTIONS);
  const account = { type: "api", key: "sk-subs-one", metadata: { managementKey: "mgmt-one" } };
  const list = (who = account, refresh = true) => provider.models({}, { auth: who, refresh });
  const first = list();
  await new Promise(setImmediate);
  const paths = calls.map(({ url }) => url.pathname);
  gate.resolve(Response.json(wrap([])));
  assert.deepEqual(Object.keys(await first).sort(), ["x/base", "x/max"]);
  assert.ok(paths.includes(PLANS) && paths.includes(SUBSCRIPTION));
  routes[DETAILS] = wrap([]);
  routes[SUBSCRIPTION] = () => new Response(null, { status: 503 });
  routes[PLANS] = () => new Response(null, { status: 503 });
  const stale = await list();
  assert.ok(stale["x/max"]);
  assert.equal(stale[Symbol.for("magpie.fellBack")], undefined);
  const warning = async () => (await auth.usage(async () => account)).windows.find((w) => w.name === "Model list");
  const row = await warning();
  assert.equal(row.aside, true);
  assert.match(row.display, /cached tier/);
  assert.match(row.display, /cached plans/);
  assert.doesNotMatch(row.display, /mgmt-one|sk-subs/);
  assert.deepEqual(Object.keys(await list({ ...account, metadata: { managementKey: "mgmt-two" } })), ["x/base"]);
  routes[SUBSCRIPTION] = () => new Response(null, { status: 403 });
  assert.deepEqual(Object.keys(await list()), ["x/base"]);
  assert.deepEqual(Object.keys(await list(account, false)), ["x/base"]);
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "pro" } });
  routes[PLANS] = wrap([plan("pro", ["x/base"])]);
  assert.deepEqual(Object.keys(await list()), ["x/base"]);
  assert.equal(await warning(), undefined);
});

test("manual warm-up refuses PAYG, missing management credentials and Extra Usage before any request", async (t) => {
  const previousEnv = process.env.ZENMUX_MANAGEMENT_API_KEY;
  delete process.env.ZENMUX_MANAGEMENT_API_KEY;
  t.after(() => {
    if (previousEnv !== undefined) process.env.ZENMUX_MANAGEMENT_API_KEY = previousEnv;
  });
  const calls = network(t, {});
  const { auth } = await ZenMux({ magpie: { cardActions: true, option: () => true } }, OPTIONS);
  const invoke = (hook, key, managementKey) => hook.action(async () => ({ type: "api", key, metadata: { managementKey } }), "zenmux", { id: "warm-up" });
  const normal = await ZenMux({ magpie: { cardActions: true } }, OPTIONS);
  await assert.rejects(invoke(normal.auth, "sk-payg-test", "mgmt"), /requires Builder/);
  await assert.rejects(invoke(normal.auth, "sk-subs-test", ""), /Management key/);
  await assert.rejects(invoke(auth, "sk-subs-test", "mgmt"), /Extra Usage/);
  assert.equal(calls.length, 0);
});

test("the confirmed Builder card action uses the selected account and sends one request", async (t) => {
  const model = "openai/gpt-5-nano";
  const idle = { resets_at: null, max_flows: 100, remaining_flows: 100, used_flows: 0, usage_percentage: 0 };
  const calls = network(t, {
    ...catalogRoutes({ models: [chatEntry(model)], plans: [plan("starter", [model])] }),
    [SUBSCRIPTION]: wrap({
      account_status: "healthy",
      plan: { tier: "starter", expires_at: new Date(Date.now() + 86_400_000).toISOString() },
      quota_5_hour: idle,
      quota_7_day: idle,
    }),
    "/api/v1/responses": { status: "completed", usage: { input_tokens: 5, output_tokens: 2 } },
  });
  const reports = [];
  const magpie = { cardActions: true, account: () => "zenmux#2", usage: (_, call) => reports.push(call) };
  const { auth } = await ZenMux({ magpie }, OPTIONS);
  const getAuth = async () => ({ type: "api", key: "sk-subs-selected", metadata: { managementKey: "mgmt-selected" } });
  const result = await auth.action(getAuth, "zenmux", { id: "warm-up" });
  assert.match(result.message, /completed/);
  assert.equal(reports[0].account, "zenmux#2");
  const posts = calls.filter(({ options }) => options.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers.get("authorization"), "Bearer sk-subs-selected");
  assert.equal(calls[0].headers.get("authorization"), "Bearer mgmt-selected");
});

test("ordinary reads do not extend the tier fallback beyond its TTL or subscription expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const routes = catalogRoutes({
    models: [chatEntry("x/max")],
    plans: [plan("starter", []), plan("max", ["x/max"]), plan("ultra", ["x/max"])],
  });
  const down = () => new Response(null, { status: 503 });
  network(t, routes);
  const { provider } = await ZenMux({}, OPTIONS);
  const auth = { type: "api", key: "sk-subs-max", metadata: { managementKey: "mgmt" } };
  const list = async (refresh) => Object.keys(await provider.models({}, { auth, refresh }));
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "max" } });
  assert.deepEqual(await list(true), ["x/max"]);
  t.mock.timers.tick(4 * 60_000);
  assert.deepEqual(await list(false), ["x/max"]);
  routes[SUBSCRIPTION] = down;
  t.mock.timers.tick(26 * 60_000);
  assert.deepEqual(await list(true), []);
  routes[SUBSCRIPTION] = wrap({ plan: { tier: "max", expires_at: new Date(Date.now() + 60_000).toISOString() } });
  assert.deepEqual(await list(true), ["x/max"]);
  t.mock.timers.tick(60_000);
  routes[SUBSCRIPTION] = down;
  assert.deepEqual(await list(true), []);
});
