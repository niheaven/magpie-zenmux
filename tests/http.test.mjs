import assert from "node:assert/strict";
import { test } from "node:test";
import { createReader, getJson, HttpError } from "../src/http.mjs";

test("getJson sends accept and optional bearer, never follows redirects", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return Response.json({ ok: true });
  });
  assert.deepEqual(await getJson("https://x.test/a", "", "model list"), { ok: true });
  assert.deepEqual(await getJson("https://x.test/b", "key-1", "subscription detail"), { ok: true });
  assert.equal(calls[0].options.headers.authorization, undefined);
  assert.equal(calls[1].options.headers.authorization, "Bearer key-1");
  assert.equal(calls[0].options.headers.accept, "application/json");
  for (const call of calls) {
    assert.equal(call.options.redirect, "error");
    assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test("getJson maps HTTP failures and invalid JSON to readable errors", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname;
    if (path === "/401") return new Response("secret-body", { status: 401 });
    if (path === "/503") return new Response("down", { status: 503 });
    return new Response("<html>not json</html>", { status: 200 });
  });
  await assert.rejects(getJson("https://x.test/401", "key", "subscription detail"), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 401);
    assert.match(error.message, /subscription detail returned HTTP 401/);
    assert.match(error.message, /Management API key/);
    assert.doesNotMatch(error.message, /key$|secret-body/);
    return true;
  });
  await assert.rejects(getJson("https://x.test/503", "key", "PAYG balance"), /PAYG balance returned HTTP 503/);
  await assert.rejects(getJson("https://x.test/html", "", "model list"), /model list returned invalid JSON/);
});

test("getJson reports an unreachable host without leaking credentials", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    getJson("https://x.test/a", "secret-key", "subscription detail"),
    (error) => {
      assert.match(error.message, /could not be reached/);
      assert.doesNotMatch(error.message, /secret-key/);
      return true;
    },
  );
});

test("createReader caches successes per url and key, and re-reads after TTL", async () => {
  let reads = 0;
  const calls = [];
  const reader = createReader({ now: () => reads });
  const read = (url, key, ttl = 1000) =>
    reader(url, key, ttl, (body) => body.data, "model list");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    reads++;
    calls.push({ url, options });
    return Response.json({ data: { url, key: options.headers.authorization ?? null, n: reads } });
  };
  try {
    const first = await read("https://x.test/a", "");
    const second = await read("https://x.test/a", "");
    assert.deepEqual(first, second);
    assert.equal(calls.length, 1);
    await read("https://x.test/a", "key");
    assert.equal(calls.length, 2);
    reads += 1001;
    const third = await read("https://x.test/a", "");
    assert.notDeepEqual(third, first);
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createReader coalesces concurrent reads and does not cache failures", async () => {
  let calls = 0;
  let fail = true;
  const reader = createReader();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (fail) return new Response("nope", { status: 500 });
    return Response.json({ data: 1 });
  };
  try {
    await assert.rejects(Promise.all([reader("https://x.test/a", "", 1000, (b) => b.data), reader("https://x.test/a", "", 1000, (b) => b.data)]));
    assert.equal(calls, 1);
    fail = false;
    const value = await reader("https://x.test/a", "", 1000, (b) => b.data);
    assert.equal(value, 1);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("timeout cooldown is opt-in and scoped to the key", async (t) => {
  let now = 0;
  const reader = createReader({ now: () => now });
  const read = (key, options) => reader("https://x.test/cost", key, 1000, (b) => b, "cost", options);
  const cooldown = { transientCooldownMs: 120_000 };
  let down = true;
  t.mock.method(globalThis, "fetch", async () => {
    if (down) throw new DOMException("timeout", "TimeoutError");
    return Response.json(42);
  });
  await assert.rejects(read("one", cooldown), /timed out/);
  await assert.rejects(read("two"), /timed out/);
  down = false;
  now = 119_999;
  await assert.rejects(read("one", cooldown), /timed out/);
  assert.equal(await read("two"), 42);
  now++;
  assert.equal(await read("one", cooldown), 42);
});

test("createReader caches a rate-limited read until Retry-After", async () => {
  let calls = 0;
  const reader = createReader();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
  };
  try {
    await assert.rejects(reader("https://x.test/rl", "k", 1000, (body) => body), (error) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 60000);
      return true;
    });
    const refresh = reader("https://x.test/rl", "k", 1000, (body) => body, "model list", { refresh: true });
    await assert.rejects(refresh, (error) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 429);
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createReader does not cache a parser failure", async () => {
  let calls = 0;
  let throwOnParse = true;
  const reader = createReader();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ data: 1 });
  };
  try {
    await assert.rejects(reader("https://x.test/a", "", 1000, () => {
      if (throwOnParse) throw new Error("bad shape");
      return 1;
    }));
    throwOnParse = false;
    assert.equal(await reader("https://x.test/a", "", 1000, () => 1), 1);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refresh limits its wait without cancelling an ordinary read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => pending.promise);
  const read = createReader();
  const load = (refresh) => read("https://x.test/slow", "", 60_000, (x) => x, "models", { refresh });
  const ordinary = load(false);
  const rejected = assert.rejects(load(true), /timed out/);
  t.mock.timers.tick(2_500);
  await new Promise(setImmediate);
  pending.resolve(Response.json({ ok: true }));
  await rejected;
  assert.deepEqual(await ordinary, { ok: true });
});
