import assert from "node:assert/strict";
import { test } from "node:test";
import { ZenMux } from "../index.mjs";
import { managementKey } from "../src/authentication.mjs";
import {
  MISSING_MANAGEMENT,
  builderUsage,
  parseAccountCost,
  parseBalanceData,
  parseUserUsage,
  paygUsage,
  usageQuery,
  usageWindows,
} from "../src/usage.mjs";
import { network, wrap } from "./helpers.mjs";

const ORIGIN = "https://zenmux.test";
const OPTIONS = { origin: ORIGIN, modelsDevOrigin: ORIGIN };
const DETAIL_PATH = "/api/v1/management/subscription/detail";
const BALANCE_PATH = "/api/v1/management/payg/balance";
const USAGE_PATH = "/api/v1/management/usage";
const USAGE_BODY = wrap({ requestCounts: "3", tokensTotal: "1500" });
const COST_PATH = "/api/v1/management/cost";
const COST_BODY = wrap({
  summary: { totalCost: "0.01", requestCounts: "3", totalTokens: "1500" },
});

const RESET_5H = "2030-02-03T04:10:00.000Z";
const RESET_7D = "2030-02-09T04:10:00.000Z";

const detail = {
  plan: { tier: "pro", expires_at: "2030-03-01T00:00:00Z" },
  account_status: "monitored",
  base_usd_per_flow: 0.03283,
  effective_usd_per_flow: 0.04,
  quota_5_hour: { max_flows: 100, used_flows: 100, usage_percentage: 1, resets_at: RESET_5H, remaining_resets: 0 },
  quota_7_day: { max_flows: 1000, used_flows: 71.5, usage_percentage: 0.0715, resets_at: RESET_7D },
};

test("builderUsage reads rolling windows, resets, status warnings and extra usage", () => {
  const withExtra = builderUsage(detail, true);
  assert.equal(withExtra.kind, "plan");
  assert.equal(withExtra.plan, "Builder · Starter");
  assert.equal(withExtra.until, "2030-03-01T00:00:00.000Z");
  assert.deepEqual(withExtra.resets, {
    count: 0,
    byWindow: true,
    fiveHour: 0,
    until: "2030-03-01T00:00:00.000Z",
  });
  assert.equal(withExtra.error, undefined);
  assert.equal(withExtra.signIn, "kept");
  assert.deepEqual(
    withExtra.windows.filter((window) => window.span).map((window) => [
      window.name,
      window.span,
      window.used,
      window.resetsAt,
      window.aside,
      window.credits,
      window.display,
    ]),
    [
      ["5 hours", 18000, 100, RESET_5H, true, true, "100 / 100 Flows"],
      ["7 days", 604800, 7.15, RESET_7D, true, true, "71.5 / 1,000 Flows"],
    ],
  );
  const status = withExtra.windows.find((window) => window.name === "Account status");
  assert.match(status.display, /monitored/);
  assert.match(status.display, /higher Flow rate/);
  assert.equal(status.aside, true);

  const without = builderUsage(detail, false);
  assert.equal(without.kind, "plan");
  assert.ok(without.windows.filter((window) => window.span).every((window) => window.aside === false && window.credits === false));
});

test("builderUsage reports missing quota windows and unrecognized status", () => {
  const card = builderUsage({ plan: { tier: "max" }, account_status: "weird" }, false);
  assert.equal(card.plan, "Builder · Max");
  assert.match(card.error, /rolling quota data/);
  assert.match(card.windows.find((window) => window.name === "Account status").display, /unrecognized/);
});

test("PAYG balance is a wallet window that keeps zero distinct and rejects other currencies", () => {
  const zero = paygUsage(parseBalanceData({ total_credits: 0, currency: "usd" }));
  assert.equal(zero.kind, "balance");
  assert.equal(zero.balance, "$0.00");
  assert.deepEqual(zero.windows, [{ name: "Balance", family: "ZenMux", balance: 0, unit: "USD", balanceText: "$0.00" }]);
  const money = paygUsage(parseBalanceData({ total_credits: 12.3456 }));
  assert.equal(money.balance, "$12.35");
  assert.deepEqual(money.windows, [
    { name: "Balance", family: "ZenMux", balance: 12.3456, unit: "USD", balanceText: "$12.35" },
  ]);
  assert.throws(() => parseBalanceData({ total_credits: 1, currency: "cny" }), /not in USD/);
  assert.throws(() => parseBalanceData({ currency: "usd" }), /no total_credits/);
});

test("managementKey prefers the prompt metadata and falls back to the environment", () => {
  assert.equal(managementKey({ metadata: { managementKey: " mgmt-1 " } }, {}), "mgmt-1");
  assert.equal(managementKey({ metadata: { platformKey: "mgmt-2" } }, {}), "mgmt-2");
  assert.equal(managementKey({}, { ZENMUX_MANAGEMENT_API_KEY: "env-key" }), "env-key");
  assert.equal(managementKey({ metadata: {} }, {}), "");
});

test("Builder usage caches the detail read and reflects the Extra Usage switch", async (t) => {
  let extra = true;
  const calls = network(t, {
    [DETAIL_PATH]: wrap(detail),
    [COST_PATH]: COST_BODY,
    [USAGE_PATH]: USAGE_BODY,
  });
  const { auth } = await ZenMux(
    { magpie: { option: (id, key) => id === "zenmux" && key === "extra-usage" && extra } },
    OPTIONS,
  );
  const getAuth = async () => ({ type: "api", key: "sk-subs-test", metadata: { managementKey: "mgmt-key" } });
  const first = await auth.usage(getAuth);
  assert.equal(first.kind, "plan");
  assert.ok(first.windows.some((window) => window.span && window.aside === true && window.credits === true));
  extra = false;
  const second = await auth.usage(getAuth);
  assert.ok(second.windows.some((window) => window.span && window.aside === false && window.credits === false));
  assert.deepEqual(
    second.windows.filter((window) => window.name === "Today" || window.name === "This month"),
    [
      { name: "Today", display: "$0.01 · 3 requests · 1.5K tokens", aside: true },
      { name: "This month", display: "$0.01 · 3 requests · 1.5K tokens", aside: true },
    ],
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url.origin, ORIGIN);
  assert.equal(calls[0].headers.get("authorization"), "Bearer mgmt-key");
  assert.equal(calls[1].url.pathname, COST_PATH);
  assert.match(calls[1].url.search, /type=cost/);
  assert.match(calls[1].url.search, /query_dimension=BIZ_DT/);
  assert.equal(calls[2].url.pathname, COST_PATH);
  assert.match(calls[2].url.search, /query_dimension=BIZ_MTH/);
});

test("usage never treats monitoring credentials as the sign-in", async (t) => {
  const previousEnv = process.env.ZENMUX_MANAGEMENT_API_KEY;
  delete process.env.ZENMUX_MANAGEMENT_API_KEY;
  t.after(() => {
    if (previousEnv !== undefined) process.env.ZENMUX_MANAGEMENT_API_KEY = previousEnv;
  });
  const calls = network(t, {
    [DETAIL_PATH]: ({ headers }) =>
      headers.get("authorization") === "Bearer good"
        ? Response.json(wrap(detail))
        : new Response("secret-body", { status: 401 }),
    [BALANCE_PATH]: () => Response.json({ error: "private content" }, { status: 403 }),
  });
  const builder = await ZenMux({}, OPTIONS);
  const missing = await builder.auth.usage(async () => ({
    type: "api",
    key: "sk-subs-test",
    metadata: {},
  }));
  assert.equal(missing.kind, "plan");
  assert.equal(missing.signIn, "kept");
  assert.equal(missing.plan, "Builder Plan");
  assert.equal(missing.error, MISSING_MANAGEMENT);
  assert.equal(calls.length, 0);

  const denied = await builder.auth.usage(async () => ({
    type: "api",
    key: "sk-subs-test",
    metadata: { managementKey: "bad" },
  }));
  assert.equal(denied.kind, "plan");
  assert.equal(denied.signIn, "kept");
  assert.match(denied.error, /HTTP 401/);
  assert.doesNotMatch(denied.error, /secret-body|bad/);

  const expired = await builder.auth.usage(async () => ({
    type: "api",
    key: "sk-unknown-wrong-plan",
    metadata: { managementKey: "good" },
  }));
  assert.equal(expired.signIn, "expired");
  assert.match(expired.error, /ZenMux API key starting with/);

  const payg = await ZenMux({}, OPTIONS);
  const balance = await payg.auth.usage(async () => ({
    type: "api",
    key: "sk-payg-test",
    metadata: { managementKey: "mgmt" },
  }));
  assert.equal(balance.kind, "balance");
  assert.equal(balance.signIn, "kept");
  assert.equal(balance.plan, "Pay As You Go");
  assert.match(balance.error, /HTTP 403/);
  assert.doesNotMatch(balance.error, /private content|mgmt/);
  const missingPayg = await payg.auth.usage(async () => ({
    type: "api",
    key: "sk-payg-test",
    metadata: {},
  }));
  assert.equal(missingPayg.kind, "balance");
  assert.equal(missingPayg.error, MISSING_MANAGEMENT);
  assert.deepEqual(calls.map(({ url }) => url.pathname), [DETAIL_PATH, BALANCE_PATH]);
});

test("PAYG usage reads the balance and the environment supplies a missing key", async (t) => {
  const previous = process.env.ZENMUX_MANAGEMENT_API_KEY;
  process.env.ZENMUX_MANAGEMENT_API_KEY = "env-mgmt";
  t.after(() => {
    if (previous === undefined) delete process.env.ZENMUX_MANAGEMENT_API_KEY;
    else process.env.ZENMUX_MANAGEMENT_API_KEY = previous;
  });
  const calls = network(t, {
    [BALANCE_PATH]: ({ headers }) =>
      headers.get("authorization") === "Bearer env-mgmt"
        ? Response.json(wrap({ total_credits: 0, currency: "usd" }))
        : Response.json({ error: "no" }, { status: 401 }),
    [COST_PATH]: COST_BODY,
    [USAGE_PATH]: USAGE_BODY,
  });
  const payg = await ZenMux({}, OPTIONS);
  const usage = await payg.auth.usage(async () => ({ type: "api", key: "sk-payg-test", metadata: {} }));
  assert.equal(usage.kind, "balance");
  assert.equal(usage.plan, "Pay As You Go");
  assert.equal(usage.balance, "$0.00");
  assert.deepEqual(
    usage.windows.map((window) => window.name),
    ["Balance", "Today", "This month"],
  );
  assert.deepEqual(usage.windows[0], { name: "Balance", family: "ZenMux", balance: 0, unit: "USD", balanceText: "$0.00" });
  assert.equal(usage.windows[1].display, "$0.01 · 3 requests · 1.5K tokens");
  assert.equal(calls.length, 3);
});

const paygAuth = async () => ({ type: "api", key: "sk-payg-test", metadata: { managementKey: "mgmt" } });

test("statistics share the card's 1500 ms budget and remain reusable after timeout or cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const pending = Promise.withResolvers();
  const calls = network(t, {
    [BALANCE_PATH]: () => {
      t.mock.timers.tick(1_000);
      return Response.json(wrap({ total_credits: 1, currency: "usd" }));
    },
    [COST_PATH]: async () => {
      await pending.promise;
      return Response.json(COST_BODY);
    },
  });
  const { auth } = await ZenMux({}, OPTIONS);
  const first = auth.usage(paygAuth);
  await new Promise(setImmediate);
  t.mock.timers.tick(499);
  assert.equal(await Promise.race([first, "waiting"]), "waiting");
  t.mock.timers.tick(1);
  const card = await first;
  assert.equal(card.balance, "$1.00");
  assert.equal(card.windows.length, 1);

  const controller = new AbortController();
  const second = auth.usage(paygAuth, {}, { signal: controller.signal });
  await new Promise(setImmediate);
  controller.abort();
  assert.deepEqual(await second, card);
  pending.resolve();
  const refreshed = await auth.usage(paygAuth);
  assert.deepEqual(refreshed.windows.map((w) => w.name), ["Balance", "Today", "This month"]);
  assert.equal(calls.length, 3);
});

test("cost server errors use fallback for two minutes before retrying", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let down = true;
  const calls = network(t, {
    [BALANCE_PATH]: wrap({ total_credits: 1, currency: "usd" }),
    [COST_PATH]: () => down ? new Response(null, { status: 503 }) : Response.json(COST_BODY),
    [USAGE_PATH]: USAGE_BODY,
  });
  const { auth } = await ZenMux({}, OPTIONS);
  const first = await auth.usage(paygAuth);
  assert.equal(first.windows[1].display, "3 requests · 1.5K tokens");
  down = false;
  t.mock.timers.tick(119_999);
  assert.deepEqual(await auth.usage(paygAuth), first);
  assert.equal(calls.length, 5);
  t.mock.timers.tick(1);
  assert.equal((await auth.usage(paygAuth)).windows[1].display, "$0.01 · 3 requests · 1.5K tokens");
  assert.equal(calls.length, 7);
});

test("account usage falls back to the usage statistics endpoint when cost is refused", async (t) => {
  const previousEnv = process.env.ZENMUX_MANAGEMENT_API_KEY;
  process.env.ZENMUX_MANAGEMENT_API_KEY = "env-mgmt";
  t.after(() => {
    if (previousEnv === undefined) delete process.env.ZENMUX_MANAGEMENT_API_KEY;
    else process.env.ZENMUX_MANAGEMENT_API_KEY = previousEnv;
  });
  const calls = network(t, {
    [BALANCE_PATH]: () => Response.json(wrap({ total_credits: 1, currency: "usd" })),
    [COST_PATH]: () => Response.json({ success: false, message: "no" }, { status: 403 }),
    [USAGE_PATH]: USAGE_BODY,
  });
  const payg = await ZenMux({}, OPTIONS);
  const usage = await payg.auth.usage(async () => ({ type: "api", key: "sk-payg-test", metadata: {} }));
  assert.equal(usage.windows[0].balance, 1);
  assert.equal(usage.windows[1].display, "3 requests · 1.5K tokens");
  assert.equal(calls.filter((call) => call.url.pathname === COST_PATH).length, 2);
  assert.equal(calls.filter((call) => call.url.pathname === USAGE_PATH).length, 2);
});

test("a rate-limited cost read is not retried or sent to the usage endpoint straight away", async (t) => {
  const calls = network(t, {
    [BALANCE_PATH]: () => Response.json(wrap({ total_credits: 1, currency: "usd" })),
    [COST_PATH]: () => Response.json({ error: "rate" }, { status: 429, headers: { "retry-after": "120" } }),
    [USAGE_PATH]: USAGE_BODY,
  });
  const payg = await ZenMux({}, OPTIONS);
  const getAuth = async () => ({ type: "api", key: "sk-payg-test", metadata: { managementKey: "mgmt" } });
  const first = await payg.auth.usage(getAuth);
  assert.deepEqual(first.windows, [{ name: "Balance", family: "ZenMux", balance: 1, unit: "USD", balanceText: "$1.00" }]);
  assert.equal(calls.filter((call) => call.url.pathname === COST_PATH).length, 2);
  assert.equal(calls.filter((call) => call.url.pathname === USAGE_PATH).length, 0);
  const second = await payg.auth.usage(getAuth);
  assert.deepEqual(second.windows, [{ name: "Balance", family: "ZenMux", balance: 1, unit: "USD", balanceText: "$1.00" }]);
  assert.equal(calls.filter((call) => call.url.pathname === COST_PATH).length, 2);
  assert.equal(calls.filter((call) => call.url.pathname === USAGE_PATH).length, 0);
});

test("account cost summary parses USD, requests and tokens", () => {
  assert.deepEqual(parseAccountCost(COST_BODY), { cost: 0.01, requests: 3, tokens: 1500 });
  assert.deepEqual(parseAccountCost(wrap({ summary: { totalCost: null, requestCounts: "0", totalTokens: "0" } })), {
    requests: 0,
    tokens: 0,
  });
  assert.throws(() => parseAccountCost({ success: false, data: null }), /unexpected format/);
  assert.throws(() => parseAccountCost(wrap({ summary: { totalCost: "x", requestCounts: "1", totalTokens: "2" } })), /invalid counts/);
});

test("account usage statistics parse counts and format display-only windows", () => {
  assert.deepEqual(parseUserUsage(USAGE_BODY), { requests: 3, tokens: 1500 });
  assert.throws(() => parseUserUsage({ success: false, data: null }), /unexpected format/);
  assert.throws(() => parseUserUsage(wrap({ requestCounts: "x" })), /no counts/);
  assert.equal(
    usageQuery("BIZ_DT", new Date("2026-12-16T05:00:00Z")),
    "type=usage&query_dimension=BIZ_DT&query_time=20261216",
  );
  assert.equal(
    usageQuery("BIZ_MTH", new Date("2026-12-16T05:00:00Z")),
    "type=usage&query_dimension=BIZ_MTH&query_time=202612",
  );
  assert.equal(
    usageQuery("BIZ_DT", new Date("2026-12-16T05:00:00Z"), "cost"),
    "type=cost&query_dimension=BIZ_DT&query_time=20261216",
  );
  assert.deepEqual(usageWindows({ cost: 0.00026, requests: 11, tokens: 153 }, undefined), [
    { name: "Today", display: "$0.00026 · 11 requests · 153 tokens", aside: true },
  ]);
  assert.deepEqual(usageWindows({ cost: 3.1546, requests: 1905, tokens: 464984147 }, undefined), [
    { name: "Today", display: "$3.15 · 1,905 requests · 465M tokens", aside: true },
  ]);
  assert.deepEqual(
    usageWindows({ requests: 1905, tokens: 464_984_147 }, undefined),
    [{ name: "Today", display: "1,905 requests · 465M tokens", aside: true }],
  );
});
