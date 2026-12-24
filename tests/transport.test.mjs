import assert from "node:assert/strict";
import { test } from "node:test";
import { endpoints } from "../src/options.mjs";
import { createLoader } from "../src/transport.mjs";
import { network } from "./helpers.mjs";

const ORIGIN = "https://zenmux.test";
const URLS = endpoints(ORIGIN, "https://models.test");
const KEY = "sk-payg-test";

function loaderFor(entries = [], preferences) {
  const catalog = {
    peek: () => entries,
    directory: async () => entries,
  };
  return createLoader({
    urls: URLS,
    getAuth: async () => ({ type: "api", key: KEY }),
    catalog,
    preferences,
  });
}

test("native protocols keep their endpoints, credentials and bodies", async (t) => {
  const entries = [
    { id: "google/gemini-3.8-flash", outputs: ["text"], supported_apis: ["gemini"] },
    { id: "cloudflare/clef-2", outputs: ["decisions"], supported_apis: ["systemone"] },
  ];
  const target = [
    "/api/v1/responses",
    "/api/v1/chat/completions",
    "/api/anthropic/v1/messages",
    "/api/vertex-ai/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent",
  ];
  const calls = network(
    t,
    Object.fromEntries(
      target.map((path) => [
        path,
        () => new Response("data: abc\n\n", { headers: { "content-type": "text/event-stream" } }),
      ]),
    ),
  );
  const loader = await loaderFor(entries);
  const body = JSON.stringify({ model: "openai/gpt-5.5", stream: true });
  const init = {
    method: "POST",
    body,
    redirect: "follow",
    headers: {
      "content-type": "application/json",
      authorization: "foreign",
      "x-api-key": "foreign",
      "x-goog-api-key": "foreign",
      "anthropic-beta": "example",
    },
  };
  const paths = [
    "/api/v1/responses",
    "/api/v1/chat/completions",
    "/api/anthropic/v1/messages",
    "/api/vertex-ai/v1/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse",
  ];
  for (const path of paths) {
    const result = await loader.fetch(ORIGIN + path, init);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "data: abc\n\n");
  }
  assert.deepEqual(calls.map((call) => call.url.pathname), target);
  assert.deepEqual(
    calls.map((call) => [call.headers.get("authorization"), call.headers.get("x-api-key"), call.url.search]),
    [
      ["Bearer " + KEY, null, ""],
      ["Bearer " + KEY, null, ""],
      [null, KEY, ""],
      ["Bearer " + KEY, null, "?alt=sse"],
    ],
  );
  assert.equal(calls[2].headers.get("anthropic-beta"), "example");
  assert.equal(calls[2].headers.get("anthropic-version"), "2023-06-01");
  for (const call of calls) {
    assert.equal(call.redirect, "error");
    assert.equal(call.headers.get("x-goog-api-key"), null);
    assert.equal(call.headers.get("content-type"), "application/json");
  }
  assert.equal(calls[0].request.method, "POST");
  assert.equal(await calls[0].request.text(), body);
});

test("request relayed on another protocol under a model's own base is sent to that protocol's ZenMux path", async (t) => {
  const calls = network(t, {
    "/api/anthropic/v1/messages": () => Response.json({ ok: "messages" }),
    "/api/v1/responses": () => Response.json({ ok: "responses" }),
    "/api/v1/chat/completions": () => Response.json({ ok: "chat" }),
    "/api/vertex-ai/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent": () =>
      new Response("data: abc\n\n", { headers: { "content-type": "text/event-stream" } }),
  });
  const loader = await loaderFor();
  const post = (path, body = "{}") =>
    loader.fetch(ORIGIN + path, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal((await post("/api/v1/messages")).status, 200);
  assert.equal((await post("/api/anthropic/v1/responses")).status, 200);
  assert.equal((await post("/api/vertex-ai/v1/chat/completions")).status, 200);
  assert.equal(
    (await post("/api/v1/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse")).status,
    200,
  );
  assert.deepEqual(calls.map((call) => call.url.pathname), [
    "/api/anthropic/v1/messages",
    "/api/v1/responses",
    "/api/v1/chat/completions",
    "/api/vertex-ai/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent",
  ]);
  assert.equal(calls[0].headers.get("x-api-key"), KEY);
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.equal(calls[1].headers.get("authorization"), "Bearer " + KEY);
  assert.equal(calls[2].headers.get("authorization"), "Bearer " + KEY);
  assert.equal(calls[3].url.search, "?alt=sse");
  assert.equal(calls[3].headers.get("authorization"), "Bearer " + KEY);
});

test("provider routing and fallback preferences are merged into chat and Responses bodies", async (t) => {
  const calls = network(t, {
    "/api/v1/chat/completions": () => Response.json({ ok: true }),
    "/api/v1/responses": () => Response.json({ ok: true }),
    "/api/anthropic/v1/messages": () => Response.json({ ok: true }),
  });
  const preferences = {
    routing: { type: "priority", primary_factor: "price" },
    fallback: "google/gemini-2.5-flash-lite",
  };
  const loader = await loaderFor([], preferences);
  const post = (path, body) =>
    loader.fetch(ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/api/v1/chat/completions", { model: "openai/gpt-5.5", messages: [] });
  await post("/api/v1/responses", { model: "openai/gpt-5.5", input: "hi" });
  await post("/api/anthropic/v1/messages", { model: "anthropic/claude-opus-5.5", messages: [] });
  assert.deepEqual(await calls[0].request.json(), {
    model: "openai/gpt-5.5",
    messages: [],
    provider: preferences,
  });
  assert.deepEqual((await calls[1].request.json()).provider, preferences);
  assert.equal((await calls[2].request.json()).provider, undefined);

  await post("/api/v1/chat/completions", { model: "openai/gpt-5.5", provider: { fallback: "openai/gpt-5" } });
  assert.deepEqual((await calls[3].request.json()).provider, { ...preferences, fallback: "openai/gpt-5" });
});

test("a 403 access_denied is marked as an expired sign-in for Magpie", async (t) => {
  network(t, {
    "/api/v1/chat/completions": ({ headers }) => {
      if (headers.get("x-case") === "safety") {
        return Response.json(
          { error: { code: "403", type: "safety_check_failed", message: "blocked" } },
          { status: 403 },
        );
      }
      if (headers.get("x-case") === "message") {
        return Response.json(
          { error: { code: "403", type: "other", message: "Invalid or missing API Key" } },
          { status: 403 },
        );
      }
      return Response.json(
        { error: { code: "403", type: "access_denied", message: "You have no permission to access this resource" } },
        { status: 403 },
      );
    },
  });
  const loader = await loaderFor();
  const post = (value) =>
    loader.fetch(ORIGIN + "/api/v1/chat/completions", {
      method: "POST",
      headers: { "x-case": value },
      body: "{}",
    });
  const denied = await post("denied");
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("x-magpie-sign-in"), "expired");
  assert.equal((await denied.json()).error.type, "access_denied");
  const byMessage = await post("message");
  assert.equal(byMessage.headers.get("x-magpie-sign-in"), "expired");
  const safety = await post("safety");
  assert.equal(safety.headers.get("x-magpie-sign-in"), null);
});

test("inference rejects other hosts, other schemes and management paths before sending a key", async (t) => {
  const calls = network(t, {});
  const loader = await loaderFor();
  for (const url of [
    "https://example.invalid/api/v1/responses",
    "http://zenmux.test/api/v1/responses",
    "https://zenmux.test:8443/api/v1/responses",
    "https://user@zenmux.test/api/v1/responses",
    ORIGIN + "/api/v1/management/subscription/detail",
    ORIGIN + "/api/v1/a/responses",
    ORIGIN + "/api/frontend/model/available/list",
  ]) {
    await assert.rejects(loader.fetch(url, { method: "POST" }), /ZenMux.*endpoint/i);
  }
  assert.equal(calls.length, 0);
});

test("an unknown key prefix is refused at loader creation and at request time", async () => {
  const catalog = { peek: () => [], directory: async () => [] };
  await assert.rejects(
    createLoader({
      urls: URLS,
        getAuth: async () => ({ type: "api", key: "sk-wrong-key" }),
      catalog,
    }),
    /ZenMux API key starting with sk-subs- or sk-ss-v1- or sk-payg- or sk-ai-v1-/,
  );
  let current = "sk-wrong-key";
  const loader = await createLoader({
    urls: URLS,
    getAuth: async () => ({ type: "api", key: current }),
    catalog,
  }).catch(() => undefined);
  assert.equal(loader, undefined);

  current = KEY;
  const ok = await createLoader({
    urls: URLS,
    getAuth: async () => ({ type: "api", key: current }),
    catalog,
  });
  current = "sk-wrong-key";
  await assert.rejects(ok.fetch(ORIGIN + "/api/v1/responses", { method: "POST" }), /API key/);
});

test("an unrecognised upstream refusal is rewritten so Magpie falls back", async (t) => {
  const CALL =
    "Invalid 'input[115].call_id': string too long. Expected a string with maximum length 64, but got a string with length 68 instead. (request_id: 90a2d0ffea6f4308903e10273e64775f)";
  const calls = network(t, {
    "/api/v1/chat/completions": () =>
      Response.json({ error: { code: "400", type: "invalid_params", message: CALL } }, { status: 400 }),
  });
  const loader = await loaderFor();
  const response = await loader.fetch(ORIGIN + "/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("content-type"), "application/json");
  const error = (await response.json()).error;
  assert.equal(error.code, "unknown_parameter");
  assert.doesNotMatch(error.message, /too long/i);
  assert.match(error.message, /maximum length 64/);
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
});

test("replies, rate limits and ZenMux's own checks pass through unchanged", async (t) => {
  network(t, {
    "/api/v1/chat/completions": ({ headers }) => {
      if (headers.get("x-case") === "429") {
        return Response.json({ error: { message: "Rate limit exceeded", type: "rate_limit", code: "429" } }, { status: 429 });
      }
      if (headers.get("x-case") === "400") {
        return Response.json({ error: { message: "Parameter messages is required", type: "invalid_params", code: "400" } }, { status: 400 });
      }
      return Response.json({ choices: [{ message: { content: "hi" } }] });
    },
  });
  const loader = await loaderFor();
  const post = (value) =>
    loader.fetch(ORIGIN + "/api/v1/chat/completions", {
      method: "POST",
      headers: { "x-case": value },
      body: "{}",
    });
  assert.deepEqual(await (await post("200")).json(), { choices: [{ message: { content: "hi" } }] });
  const limited = await post("429");
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: { message: "Rate limit exceeded", type: "rate_limit", code: "429" } });
  const missing = await post("400");
  assert.equal(missing.status, 400);
  const missingText = await missing.text();
  assert.match(missingText, /Parameter messages is required/);
  assert.doesNotMatch(missingText, /unknown_parameter/);
});

test("an error-only event stream becomes the JSON 400 a refusal would be", async (t) => {
  const CALL =
    "Invalid 'input[115].call_id': string too long. Expected a string with maximum length 64, but got a string with length 68 instead. (request_id: 90a2d0ffea6f4308903e10273e64775f)";
  const raw = ": ZENMUX PROCESSING\n\ndata: " + JSON.stringify({ error: { code: "400", type: "invalid_params", message: CALL } }) + "\n\n";
  const bytes = new TextEncoder().encode(raw);
  const mid = Math.floor(bytes.length / 2);
  network(t, {
    "/api/v1/chat/completions": () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, mid));
            controller.enqueue(bytes.subarray(mid));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      ),
  });
  const loader = await loaderFor();
  const response = await loader.fetch(ORIGIN + "/api/v1/chat/completions", { method: "POST" });
  assert.equal(response.status, 400);
  const error = (await response.json()).error;
  assert.equal(error.code, "unknown_parameter");
  assert.doesNotMatch(error.message, /too long/i);
  assert.match(error.message, /length 68/);
});

test("a role chunk is not content yet; a delta or a tool call is", async (t) => {
  const CALL =
    "Invalid 'input[115].call_id': string too long. Expected a string with maximum length 64, but got a string with length 68 instead. (request_id: 90a2d0ffea6f4308903e10273e64775f)";
  const events = (rows) =>
    rows.map((row) => (typeof row === "string" ? row : "data: " + JSON.stringify(row))).join("\n\n") + "\n\n";
  network(t, {
    "/api/v1/chat/completions": ({ headers }) => {
      const which = headers.get("x-case");
      const rows =
        which === "role"
          ? [
              { choices: [{ delta: { role: "assistant", content: "" } }] },
              { error: { code: "400", type: "invalid_params", message: CALL } },
            ]
          : which === "tool"
            ? [
                { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: "" } }] } }] },
                { error: { message: CALL, type: "invalid_params" } },
              ]
            : [
                ": ZENMUX PROCESSING",
                { choices: [{ delta: { content: "hello" } }] },
                { error: { message: CALL, type: "invalid_params" } },
              ];
      return new Response(events(rows), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const loader = await loaderFor();
  const post = (value) =>
    loader.fetch(ORIGIN + "/api/v1/chat/completions", { method: "POST", headers: { "x-case": value } });
  const role = await post("role");
  assert.equal(role.status, 400);
  assert.doesNotMatch((await role.json()).error.message, /too long/i);
  const begun = await post("content");
  assert.equal(begun.status, 200);
  const text = await begun.text();
  assert.match(text, /hello/);
  assert.match(text, /too long/);
  assert.match(text, /ZENMUX PROCESSING/);
  const tool = await post("tool");
  assert.equal(tool.status, 200);
  assert.match(await tool.text(), /call_1/);
});

test("System One questions reach ZenMux's systemone endpoint for decision models only", async (t) => {
  const entries = [
    { id: "cloudflare/clef-2", outputs: ["decisions"], supported_apis: ["systemone"] },
    { id: "deepseek/deepseek-v4.1-flash", outputs: ["text"], supported_apis: ["chat.completions"] },
  ];
  const calls = network(t, {
    "/api/v1/systemone": ({ request }) =>
      Response.json({ model: "cloudflare/clef-2", answers: {}, usage: { input_tokens: 1, output_tokens: 1 } }),
  });
  const loader = await loaderFor(entries);
  const body = { model: "cloudflare/clef-2", state: "hello", questions: {} };
  const ok = await loader.fetch(ORIGIN + "/api/v1/systemone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  assert.deepEqual(await calls[0].request.json(), body);

  const refused = await loader.fetch(ORIGIN + "/api/v1/systemone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash", state: "x", questions: {} }),
  });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error.message, /not a decision model/);

  const wrongMethod = await loader.fetch(ORIGIN + "/api/v1/systemone", { method: "GET" });
  assert.equal(wrongMethod.status, 405);
});

test("image requests are translated to OpenAI Images for models that take it", async (t) => {
  const entries = [
    { id: "google/imagen-5", outputs: ["image"], supported_apis: ["images"], context_length: 1000 },
  ];
  const calls = network(t, {
    "/api/v1/images/generations": ({ request }) =>
      Response.json({ data: [{ b64_json: "AAAA", mimeType: "image/png" }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } }),
  });
  const loader = await loaderFor(entries);
  const response = await loader.fetch(ORIGIN + "/api/vertex-ai/v1/models/google/imagen-5:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: "draw a cat" }] }] }),
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.candidates[0].content.parts[0].inlineData.data, "AAAA");
  assert.equal(json.usageMetadata.totalTokenCount, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  const sent = await calls[0].request.json();
  assert.deepEqual(sent, { model: "google/imagen-5", prompt: "draw a cat", n: 1, response_format: "b64_json" });
});

test("imagen-only models go to Vertex predict and answer in Gemini shape", async (t) => {
  const entries = [
    { id: "qwen/qwen-image-3.0", outputs: ["image"], supported_apis: ["imagen"], context_length: 1024 },
  ];
  const calls = network(t, {
    "/api/vertex-ai/v1/publishers/qwen/models/qwen-image-3.0:predict": () =>
      Response.json({
        predictions: [{ bytesBase64Encoded: "AAAA", mimeType: "image/png" }],
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      }),
  });
  const loader = await loaderFor(entries);
  const response = await loader.fetch(ORIGIN + "/api/vertex-ai/v1/models/qwen/qwen-image-3.0:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: "draw a cat" }] }] }),
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.candidates[0].content.parts[0].inlineData.data, "AAAA");
  assert.equal(json.usageMetadata.totalTokenCount, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/api/vertex-ai/v1/publishers/qwen/models/qwen-image-3.0:predict");
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  const sent = await calls[0].request.json();
  assert.equal(sent.instances[0].prompt, "draw a cat");
  assert.deepEqual(sent.parameters, { sampleCount: 1 });
});

test("Magpie's OpenAI Images requests for imagen models go to Vertex predict", async (t) => {
  const entries = [
    { id: "qwen/qwen-image-3.0", outputs: ["image"], supported_apis: ["imagen"], context_length: 1024 },
  ];
  const calls = network(t, {
    "/api/vertex-ai/v1/publishers/qwen/models/qwen-image-3.0:predict": () =>
      Response.json({
        predictions: [{ bytesBase64Encoded: "AAAA", mimeType: "image/png" }],
        usage: { input_tokens: 5, output_tokens: 10, total_tokens: 15 },
      }),
  });
  const loader = await loaderFor(entries);
  const response = await loader.fetch(ORIGIN + "/api/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen/qwen-image-3.0", prompt: "draw a cat", n: 1, size: "1024x1024" }),
  });
  assert.equal(response.status, 200);
  const generated = await response.json();
  assert.equal(typeof generated.created, "number");
  assert.deepEqual(
    { data: generated.data, usage: generated.usage },
    {
      data: [{ b64_json: "AAAA", media_type: "image/png" }],
      usage: { input_tokens: 5, output_tokens: 10, total_tokens: 15 },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/api/vertex-ai/v1/publishers/qwen/models/qwen-image-3.0:predict");
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  assert.deepEqual(await calls[0].request.json(), {
    instances: [{ prompt: "draw a cat" }],
    parameters: { sampleCount: 1, aspectRatio: "1:1" },
  });

  const form = new FormData();
  form.set("model", "qwen/qwen-image-3.0");
  form.set("prompt", "edit this");
  form.set("n", "1");
  form.set("size", "1536x1024");
  form.set("image", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "in.png");
  const edited = await loader.fetch(ORIGIN + "/api/v1/images/edits", { method: "POST", body: form });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).data[0].b64_json, "AAAA");
  const sentEdit = await calls[1].request.json();
  assert.equal(sentEdit.instances[0].prompt, "edit this");
  assert.equal(sentEdit.parameters.aspectRatio, "3:2");
  assert.deepEqual(sentEdit.instances[0].referenceImages[0].referenceImage, {
    bytesBase64Encoded: Buffer.from([1, 2, 3]).toString("base64"),
    mimeType: "image/png",
  });
});

test("OpenAI Images requests from Magpie pass through to ZenMux", async (t) => {
  const calls = network(t, {
    "/api/v1/images/generations": () =>
      Response.json({ created: 1, data: [{ b64_json: "AAAA" }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } }),
  });
  const loader = await loaderFor([
    { id: "openai/gpt-image-2.6-flare", outputs: ["image"], supported_apis: ["images"] },
  ]);
  const body = { model: "openai/gpt-image-2.6-flare", prompt: "draw a magpie", n: 1, size: "1024x1024" };
  const response = await loader.fetch(ORIGIN + "/api/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].b64_json, "AAAA");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/api/v1/images/generations");
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  assert.deepEqual(await calls[0].request.json(), body);
});

test("Anthropic count_tokens passes through on its own base and relayed from another base", async (t) => {
  const calls = network(t, {
    "/api/anthropic/v1/messages/count_tokens": () => Response.json({ input_tokens: 42 }),
  });
  const loader = await loaderFor([
    { id: "openai/gpt-5.5", outputs: ["text"], supported_apis: ["responses", "messages"] },
  ]);
  const body = { model: "openai/gpt-5.5", messages: [{ role: "user", content: "hi" }] };
  for (const path of ["/api/anthropic/v1/messages/count_tokens", "/api/v1/messages/count_tokens"]) {
    const response = await loader.fetch(ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).input_tokens, 42);
  }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url.pathname, "/api/anthropic/v1/messages/count_tokens");
    assert.equal(call.headers.get("x-api-key"), KEY);
    assert.equal(call.headers.get("anthropic-version"), "2023-06-01");
  }
});

test("embeddings pass through to ZenMux unchanged", async (t) => {
  const calls = network(t, {
    "/api/v1/embeddings": () =>
      Response.json({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1] }] }),
  });
  const loader = await loaderFor();
  const body = { model: "openai/text-embedding-3-small", input: "hello" };
  const response = await loader.fetch(ORIGIN + "/api/v1/embeddings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data[0].embedding, [0.1]);
  assert.deepEqual(await calls[0].request.json(), body);
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
});

test("Cohere-shaped rerank requests are translated to ZenMux's input shape", async (t) => {
  const calls = network(t, {
    "/api/v1/rerank": () =>
      Response.json({ object: "list", model: "qwen/qwen3-rerank", results: [{ index: 0, relevance_score: 0.5 }] }),
  });
  const loader = await loaderFor();
  const response = await loader.fetch(ORIGIN + "/api/v1/rerank", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen/qwen3-rerank",
      query: "hello",
      documents: [{ text: "hello world" }, "bye"],
      top_n: 1,
      return_documents: false,
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results, [{ index: 0, relevance_score: 0.5 }]);
  assert.deepEqual(await calls[0].request.json(), {
    model: "qwen/qwen3-rerank",
    input: { query: "hello", documents: ["hello world", "bye"] },
    parameters: { top_n: 1, return_documents: false },
  });

  const native = { model: "qwen/qwen3-rerank", input: { query: "q", documents: ["d"] } };
  await loader.fetch(ORIGIN + "/api/v1/rerank", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(native),
  });
  assert.deepEqual(await calls[1].request.json(), native);
});

test("ZenMux's JSON speech answer becomes audio bytes", async (t) => {
  const audio = Buffer.from("ID3fake-mp3").toString("base64");
  network(t, {
    "/api/v1/audio/speech": () =>
      Response.json({ audio, mime_type: "audio/mpeg", model: "qwen/qwen-audio-3.1-tts-flash" }),
  });
  const loader = await loaderFor();
  const response = await loader.fetch(ORIGIN + "/api/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen/qwen-audio-3.1-tts-flash", input: "hi", voice: "longanlingxin_v3.1" }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(await response.text(), "ID3fake-mp3");
});

test("audio.generations speech models use ZenMux audio generations and return audio bytes", async (t) => {
  const entries = [
    {
      id: "bytedance/doubao-seed-audio-1.5",
      outputs: ["audio", "video"],
      supported_apis: ["audio.generations"],
    },
  ];
  const calls = network(t, {
    "/api/v1/audio/generations": () =>
      Response.json({
        id: "cg-1",
        model: "bytedance/doubao-seed-audio-1.5",
        content: { audios: [{ url: "https://files.test/output.wav", type: "composite" }] },
        output_format: "wav",
      }),
    "/output.wav": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/wav" } }),
  });
  const loader = await loaderFor(entries);
  const response = await loader.fetch(ORIGIN + "/api/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "bytedance/doubao-seed-audio-1.5",
      input: "Read in a cheerful voice: welcome.",
      response_format: "wav",
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.pathname, "/api/v1/audio/generations");
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + KEY);
  assert.deepEqual(await calls[0].request.json(), {
    model: "bytedance/doubao-seed-audio-1.5",
    content: [{ type: "text", text: "Read in a cheerful voice: welcome." }],
    output_format: "wav",
  });
  assert.equal(calls[1].headers.get("authorization"), null);
});

test("OpenAI multipart transcriptions become ZenMux JSON and map alias ids back", async (t) => {
  const entries = [
    { id: "qwen/qwen3-asr-flash", outputs: ["text"], supported_apis: ["chat.completions", "audio.transcriptions"] },
  ];
  const calls = network(t, {
    "/api/v1/audio/transcriptions": () =>
      Response.json({ text: "hello world", model: "qwen/qwen3-asr-flash", usage: { total_tokens: 5 } }),
  });
  const loader = await loaderFor(entries);
  const form = new FormData();
  form.set("model", "qwen/qwen3-asr-flash-transcribe");
  form.set("language", "en");
  form.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "tone.wav");
  const response = await loader.fetch(
    new Request(ORIGIN + "/api/v1/audio/transcriptions", { method: "POST", body: form }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    text: "hello world",
    model: "qwen/qwen3-asr-flash",
    usage: { total_tokens: 5 },
  });
  const sent = await calls[0].request.json();
  assert.deepEqual(sent, {
    model: "qwen/qwen3-asr-flash",
    input_audio: { data: Buffer.from([1, 2, 3]).toString("base64"), format: "wav" },
    language: "en",
  });

  const textForm = new FormData();
  textForm.set("model", "qwen/qwen3-asr-flash-transcribe");
  textForm.set("languages[]", "zh");
  textForm.set("response_format", "text");
  textForm.set("file", new Blob([new Uint8Array([4])], { type: "audio/mpeg" }), "a.mp3");
  const plain = await loader.fetch(
    new Request(ORIGIN + "/api/v1/audio/transcriptions", { method: "POST", body: textForm }),
  );
  assert.equal(await plain.text(), "hello world");
  assert.match(plain.headers.get("content-type"), /text\/plain/);
  const second = await calls[1].request.json();
  assert.equal(second.input_audio.format, "mp3");
  assert.equal(second.language, "zh");
});
