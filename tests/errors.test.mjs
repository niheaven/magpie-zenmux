import assert from "node:assert/strict";
import { test } from "node:test";
import { providerError, rewriteUpstream } from "../src/errors.mjs";

const CALL =
  "Invalid 'input[115].call_id': string too long. Expected a string with maximum length 64, but got a string with length 68 instead. (request_id: 90a2d0ffea6f4308903e10273e64775f)";
const zen = (status, message, extra = {}) =>
  JSON.stringify({ error: { code: String(status), type: extra.type ?? "invalid_params", message, ...extra } });
const said = (out) => JSON.parse(out.body).error;

test("an upstream field refusal becomes unknown_parameter so routing groups fall back", () => {
  const out = providerError(400, zen(400, CALL));
  assert.equal(out.status, 400);
  const error = said(out);
  assert.equal(error.type, "invalid_request_error");
  assert.equal(error.code, "unknown_parameter");
  assert.doesNotMatch(error.message, /too long/i);
  assert.match(error.message, /over the limit/);
  assert.match(error.message, /maximum length 64/);
  assert.match(error.message, /length 68/);
  assert.match(error.message, /call_id/);
});

test("length-only wordings and 422 upstream refusals are rewritten too", () => {
  for (const message of [
    "Expected a string with maximum length 64, but got a string with length 68 instead.",
    "Invalid 'input[3].id': string too large. Expected a string with maximum length 64, but got a string with length 68 instead.",
    'Invalid "tools[0].id": string too big. Expected a string with maximum length 64, but got a string with length 68 instead.',
  ]) {
    const out = providerError(400, zen(400, message));
    assert.equal(out?.status, 400);
    assert.equal(said(out).code, "unknown_parameter");
    assert.doesNotMatch(said(out).message, /too long|too large|too big/i);
  }
  const out = providerError(
    422,
    JSON.stringify({
      error: { code: "422", type: "provider_unprocessable_entity_error", message: "the tool schema is not one this model takes" },
    }),
  );
  assert.equal(out.status, 422);
  assert.equal(said(out).code, "unknown_parameter");
  assert.match(said(out).message, /tool schema/);
});

test("wordings Magpie already classifies are left unchanged", () => {
  const untouched = [
    [400, JSON.stringify({ error: { message: "Unknown parameter: 'reasoning.summary'.", code: "unknown_parameter" } })],
    [400, JSON.stringify({ error: { message: "string too long", code: "unknown_parameter" } })],
    [400, JSON.stringify({ error: { message: "prompt is too long" } })],
    [400, JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens" } })],
    [400, JSON.stringify({ error: { message: "内容太长了，请精简输入或开启新对话 (request_id: abc)" } })],
    [422, JSON.stringify({ error: { code: "422", type: "provider_unprocessable_entity_error", message: "prompt is too long" } })],
    [400, zen(400, "Parameter messages is required")],
    [400, zen(400, "Model openai/gpt-5.5 is not valid")],
    [400, JSON.stringify({ error: { message: "messages: field required" } })],
    [400, JSON.stringify({ error: { message: "tools.0.input_schema: Field required" } })],
    [400, zen(400, "You exceeded your current quota (request_id: abc)")],
    [400, zen(400, "Parameter temperature is not valid")],
    [429, zen(429, CALL, { type: "rate_limit" })],
    [413, JSON.stringify({ error: { code: "413", type: "invalid_params", message: "Prompt is too long" } })],
    [401, zen(401, CALL)],
    [500, zen(500, CALL, { type: "provider_error" })],
  ];
  for (const [status, body] of untouched) assert.equal(providerError(status, body), null, status + " " + body);
});

const streamResponse = (text, headers = {}) =>
  new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  });
const eventStream = (...rows) => rows.map((row) => "data: " + JSON.stringify(row) + "\n\n").join("");

test("documented 402 credit errors wrapped in a 200 event stream become HTTP 402", async () => {
  for (const type of ["insufficient_credit", "reject_no_credit", "quote_exceeded"]) {
    const payload = { error: { code: "402", type, message: type + " message" } };
    const raw = ": ZENMUX PROCESSING\n\n" + eventStream(payload);
    const response = await rewriteUpstream(
      streamResponse(raw, { "retry-after": "45", "x-zenmux-requestid": "req-402" }),
    );
    assert.equal(response.status, 402);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("retry-after"), "45");
    assert.equal(response.headers.get("x-zenmux-requestid"), "req-402");
    assert.deepEqual(await response.json(), payload);
  }
});

test("a documented rate_limit error in a 200 event stream becomes HTTP 429 and keeps its wait", async () => {
  const payload = { error: { code: "429", type: "rate_limit", message: "Rate limit exceeded" } };
  const response = await rewriteUpstream(streamResponse(eventStream(payload), { "retry-after": "17" }));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "17");
  assert.deepEqual(await response.json(), payload);

  const anthropic = {
    type: "error",
    error: { code: "429", type: "rate_limit", message: "Slow down" },
    headers: { "retry-after": "9" },
  };
  const nested = await rewriteUpstream(streamResponse(eventStream(anthropic)));
  assert.equal(nested.status, 429);
  assert.equal(nested.headers.get("retry-after"), "9");
  assert.deepEqual(await nested.json(), anthropic);

  anthropic.headers["retry-after"] = "9\r\ninvalid";
  const invalid = await rewriteUpstream(streamResponse(eventStream(anthropic)));
  assert.equal(invalid.status, 429);
  assert.equal(invalid.headers.has("retry-after"), false);

  const failed = {
    type: "response.failed",
    response: { error: { code: "402", type: "quote_exceeded", message: "Subscription quota exhausted" } },
  };
  const wrapped = await rewriteUpstream(streamResponse(eventStream(failed)));
  assert.equal(wrapped.status, 402);
  assert.deepEqual(await wrapped.json(), failed);
});

test("documented HTTP 402 and 429 replies pass through with body, status and Retry-After", async () => {
  for (const [status, type] of [
    [402, "insufficient_credit"],
    [402, "reject_no_credit"],
    [402, "quote_exceeded"],
    [429, "rate_limit"],
  ]) {
    const body = JSON.stringify({ error: { code: String(status), type, message: "said" } });
    const upstream = new Response(body, {
      status,
      headers: { "content-type": "application/json", "retry-after": "30" },
    });
    const response = await rewriteUpstream(upstream);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(await response.text(), body);
  }
});

test("unrelated stream errors stay streams and errors after content are untouched", async () => {
  const unrelated = [
    { error: { code: "402", type: "invalid_params", message: "unexpected failure" } },
    { error: { code: "429", type: "server_error", message: "unexpected failure" } },
    { error: { code: 429, type: "rate_limit", message: "Rate limit exceeded" } },
  ];
  for (const payload of unrelated) {
    const raw = eventStream(payload);
    const response = await rewriteUpstream(streamResponse(raw));
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(await response.text(), raw);
  }
  const partial = { error: { code: "402", type: "quote_exceeded", message: "Subscription quota exhausted" } };
  const raw = eventStream({ choices: [{ delta: { content: "hello" } }] }, partial);
  const response = await rewriteUpstream(streamResponse(raw));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), raw);
});
