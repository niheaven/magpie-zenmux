import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ZenMux } from "../index.mjs";
import { createCatalog } from "../src/catalog.mjs";
import { createReader } from "../src/http.mjs";
import { endpoints } from "../src/options.mjs";
import {
  WARM_RETRY_MAX_MS,
  WARM_RETRY_MS,
  WARM_TRIES,
  applyWarmupOutcome,
  dailyDue,
  heldForDay,
  parseDailyTimes,
  planAccountWarmup,
} from "../src/warmup.mjs";
import { createWarmupController } from "../src/warmup-loop.mjs";

const ORIGIN = "https://zenmux.ai";
const URLS = endpoints(ORIGIN, "https://models.dev");
const detailPath = "/api/v1/management/subscription/detail";
const plansPath = "/api/subscription/public/get_all_plans";
const modelsPath = "/api/v1/models";
const detailsPath = "/api/frontend/model/available/list";
const responsesPath = "/api/v1/responses";
const model = "openai/gpt-5-nano";

const localMs = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
const hoursFrom = (baseMs, count) => new Date(baseMs + count * 3600_000).toISOString();

function quotaWindow(resets_at, used_flows = 0) {
  return {
    resets_at,
    used_flows,
    max_flows: 100,
    remaining_flows: 100 - used_flows,
    usage_percentage: used_flows / 100,
  };
}

function subscription(fiveHours, week, nowMs = Date.now()) {
  return {
    account_status: "healthy",
    plan: { tier: "starter", expires_at: hoursFrom(nowMs, 300) },
    quota_5_hour: fiveHours ?? quotaWindow(null),
    quota_7_day: week ?? quotaWindow(hoursFrom(nowMs, 40), 10),
  };
}

function simulateZenMux(
  t,
  detailsByPlatformKey,
  {
    responseStatus = 200,
    responseBody = { status: "completed", usage: { input_tokens: 5, output_tokens: 2 } },
  } = {},
) {
  const calls = [];
  const queues = new Map(
    (Array.isArray(detailsByPlatformKey)
      ? [["platform-key", [...detailsByPlatformKey]]]
      : Object.entries(detailsByPlatformKey).map(([key, value]) => [key, [...value]])
    ).map(([key, value]) => [key, value]),
  );

  t.mock.method(globalThis, "fetch", async (address, options) => {
    const url = new URL(address instanceof Request ? address.url : address);
    assert.equal(url.origin, ORIGIN);
    assert.equal(options.redirect ?? address?.redirect, "error");
    const auth = new Headers(options.headers).get("authorization");
    calls.push({ path: url.pathname, auth });

    switch (url.pathname) {
      case detailPath: {
        const token = auth?.replace(/^Bearer /, "");
        const list = queues.get(token);
        assert.ok(list && list.length, "Unexpected subscription lookup for " + token);
        return Response.json({ success: true, data: list.shift() });
      }
      case "/api/v1/management/cost":
        return Response.json({ success: true, data: { summary: { totalCost: "0.001", requestCounts: "2", totalTokens: "50" } } });
      case "/api/v1/management/usage":
        return Response.json({ success: true, data: { requestCounts: "2", tokensTotal: "50" } });
      case plansPath:
        assert.equal(auth, null);
        return Response.json({ success: true, data: [{ planKey: "starter", models: [{ model_slug: model }] }] });
      case modelsPath:
        return Response.json({ data: [{ id: model, output_modalities: ["text"] }] });
      case "/api/vertex-ai/v1beta/models":
        return Response.json({ models: [] });
      case detailsPath:
        return Response.json({ success: true, data: [] });
      case responsesPath: {
        assert.equal(options.method, "POST");
        const body = JSON.parse(options.body);
        assert.equal(body.model, model);
        assert.equal(body.input, "Reply OK.");
        assert.equal(body.max_output_tokens, 32);
        assert.equal(body.store, false);
        assert.equal(body.stream, false);
        assert.ok(options.signal instanceof AbortSignal);
        return Response.json(responseBody, { status: responseStatus });
      }
      default:
        assert.fail("Unexpected endpoint: " + url.pathname);
    }
  });

  return { calls };
}

function controller(options) {
  const catalog = createCatalog({ read: createReader(), urls: URLS });
  return createWarmupController({ urls: URLS, catalog, ...options });
}

test("Builder exposes auto warm-up switches and a confirmed manual warm-up action", async (t) => {
  const nowMs = Date.now();
  const sim = simulateZenMux(t, [
    subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
  ]);
  const { auth } = await ZenMux({ magpie: { cardActions: true } });
  assert.deepEqual(
    auth.options.map((option) => [option.key, option.default]),
    [
      ["extra-usage", false],
      ["auto-warmup-7d", false],
      ["auto-warmup-5h", false],
    ],
  );
  assert.equal(typeof auth.action, "function");
  const usage = await auth.usage(async () => ({
    type: "api",
    key: "sk-subs-subscription-key",
    metadata: { managementKey: "platform-key" },
  }));
  assert.equal(usage.actions.length, 2);
  assert.deepEqual(usage.actions[0], {
    id: "manage-subscription", label: "Manage subscription", labels: { zh: "管理订阅" },
  });
  const action = usage.actions[1];
  assert.equal(action.id, "warm-up");
  assert.equal(action.label, "Warm up now");
  assert.equal(action.labels.zh, "立即预热");
  assert.match(action.confirm, /\S/);
  assert.match(action.confirms.zh, /\S/);
  assert.deepEqual(await auth.action(async () => ({}), "zenmux", { id: "manage-subscription" }), {
    url: "https://zenmux.ai/platform/subscription",
    message: "Manage subscription",
  });
  const withoutFlag = await ZenMux({});
  const plainUsage = await withoutFlag.auth.usage(async () => ({
    type: "api",
    key: "sk-subs-subscription-key",
    metadata: { managementKey: "platform-key" },
  }));
  assert.equal(plainUsage.actions, undefined);
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 0);
  const payg = await ZenMux({ magpie: { cardActions: true } });
  assert.equal(typeof payg.auth.action, "function");
  assert.deepEqual(await payg.auth.action(async () => ({}), "zenmux", { id: "top-up" }), {
    url: "https://zenmux.ai/platform/pay-as-you-go",
    message: "Top up",
  });
  await assert.rejects(payg.auth.action(async () => ({}), "zenmux", { id: "use-reset" }), /Unknown ZenMux action/);
});

test("parseDailyTimes normalizes, deduplicates, sorts and ignores invalid clocks", () => {
  assert.deepEqual(parseDailyTimes(["18:00", "6:05", "06:05", "25:00", "bad", "00:00"]), ["00:00", "06:05", "18:00"]);
  assert.deepEqual(parseDailyTimes("7:30"), ["07:30"]);
  assert.deepEqual(parseDailyTimes(null), []);
});

test("dailyDue triggers within 1h slack, deduplicates same slot, and skips past slack", () => {
  const idle5h = { idle: true, resetsAt: null, used: 0 };
  const running5h = { idle: false, resetsAt: "2030-01-01T12:00:00.000Z", used: 5 };

  const atSix = localMs(2030, 5, 10, 6, 0);
  const d1 = dailyDue(["06:00"], "", idle5h, atSix);
  assert.deepEqual(d1, { day: "2030-05-10 06:00", due: true });
  assert.equal(dailyDue(["06:00"], d1.day, idle5h, localMs(2030, 5, 10, 6, 30)).due, false);
  assert.equal(dailyDue(["06:00"], "", running5h, localMs(2030, 5, 10, 6, 30)).due, false);
  assert.equal(dailyDue(["06:00"], "", idle5h, localMs(2030, 5, 10, 6, 59)).due, true);
  assert.equal(dailyDue(["06:00"], "", idle5h, localMs(2030, 5, 10, 7, 1)).due, false);
  assert.deepEqual(dailyDue(["06:00", "18:00"], d1.day, idle5h, localMs(2030, 5, 10, 18, 10)), {
    day: "2030-05-10 18:00",
    due: true,
  });
});

test("heldForDay holds back 5h and co-idle 7d resets within 5h of daily time", () => {
  const atTwoAm = localMs(2030, 5, 10, 2, 0);
  assert.equal(heldForDay(["06:00"], 5 * 3600_000, atTwoAm), true);

  const bothIdle = subscription(quotaWindow(null), quotaWindow(null), atTwoAm);
  const heldBoth = planAccountWarmup(null, bothIdle, { warm5h: true, warm7d: true, dailyTimes: ["06:00"] }, atTwoAm);
  assert.equal(heldBoth.shouldWarm, false);

  const only7dIdle = subscription(quotaWindow(hoursFrom(atTwoAm, 3), 10), quotaWindow(null), atTwoAm);
  const allow7d = planAccountWarmup(null, only7dIdle, { warm5h: true, warm7d: true, dailyTimes: ["06:00"] }, atTwoAm);
  assert.deepEqual(allow7d.targets, ["7d"]);

  const atSix = localMs(2030, 5, 10, 6, 0);
  const dailyOnly = planAccountWarmup(
    null,
    subscription(quotaWindow(null), quotaWindow(hoursFrom(atSix, 40), 10), atSix),
    { warm5h: false, warm7d: false, dailyTimes: ["06:00"] },
    atSix,
  );
  assert.equal(dailyOnly.shouldWarm, true);
  assert.deepEqual(dailyOnly.targets, ["5h"]);
  assert.equal(dailyOnly.dailyKey, "2030-05-10 06:00");
});

test("failure retries stop after 3 tries and unconfirmed warm-up backs off exponentially", () => {
  const t0 = localMs(2030, 5, 10, 10, 0);
  const idleDetail = subscription(quotaWindow(null), quotaWindow(hoursFrom(t0, 40), 10), t0);
  const cfg = { warm5h: true, warm7d: false, dailyTimes: [] };

  let state = null;
  for (let i = 0; i < WARM_TRIES; i++) {
    const plan = planAccountWarmup(state, idleDetail, cfg, t0 + i * 60_000);
    assert.equal(plan.shouldWarm, true);
    state = applyWarmupOutcome(plan.next, plan.targets, { ok: false, error: "boom" }, plan.dailyKey, t0 + i * 60_000);
  }
  assert.equal(state["5h"].failed, WARM_TRIES);
  assert.equal(planAccountWarmup(state, idleDetail, cfg, t0 + 10 * 60_000).shouldWarm, false);

  const runningDetail = subscription(quotaWindow(hoursFrom(t0, 5), 1), quotaWindow(hoursFrom(t0, 40), 10), t0);
  const seenRunning = planAccountWarmup(state, runningDetail, cfg, t0 + 20 * 60_000);
  assert.equal(seenRunning.shouldWarm, false);
  const resetAgain = planAccountWarmup(seenRunning.next, idleDetail, cfg, t0 + 6 * 3600_000);
  assert.equal(resetAgain.shouldWarm, true);

  let backoffState = null;
  let cursor = t0;
  const expectedDelays = [WARM_RETRY_MS, WARM_RETRY_MS * 2, WARM_RETRY_MS * 4, WARM_RETRY_MS * 8, WARM_RETRY_MAX_MS, WARM_RETRY_MAX_MS];
  for (const delay of expectedDelays) {
    const plan = planAccountWarmup(backoffState, idleDetail, cfg, cursor);
    assert.equal(plan.shouldWarm, true);
    backoffState = applyWarmupOutcome(plan.next, plan.targets, { ok: true, after: idleDetail }, "", cursor);
    assert.equal(planAccountWarmup(backoffState, idleDetail, cfg, cursor + delay - 1000).shouldWarm, false);
    cursor += delay;
  }
  assert.equal(planAccountWarmup(backoffState, idleDetail, cfg, cursor).shouldWarm, true);
});

test("controller discovers multi-account auth, warms idle windows, persists state without secrets, and reports usage", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zenmux-warmup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowMs = localMs(2030, 5, 10, 10, 0);
  await writeFile(
    path.join(dir, "plugin-auth.json"),
    JSON.stringify({
      "zenmux": { key: "sk-subs-key-1", metadata: { managementKey: "mgmt-key-1" } },
      "zenmux#work": { key: "sk-subs-key-2", metadata: { platformKey: "mgmt-key-2" } },
      "zenmux#no-mgmt": { key: "sk-subs-key-3" },
      "zenmux#payg": { key: "sk-payg-key", metadata: { managementKey: "mgmt-payg" } },
    }),
  );

  const sim = simulateZenMux(t, {
    "mgmt-key-1": [
      subscription(quotaWindow(null), quotaWindow(null), nowMs),
      subscription(quotaWindow(null), quotaWindow(null), nowMs),
      subscription(quotaWindow(hoursFrom(nowMs, 5), 0.1), quotaWindow(hoursFrom(nowMs, 168), 0.1), nowMs),
      subscription(quotaWindow(hoursFrom(nowMs, 5), 0.1), quotaWindow(hoursFrom(nowMs, 168), 0.1), nowMs),
    ],
    "mgmt-key-2": [
      subscription(quotaWindow(hoursFrom(nowMs, 4), 10), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
      subscription(quotaWindow(hoursFrom(nowMs, 4), 10), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
    ],
  });

  const reported = [];
  const warm = controller({
    directory: dir,
    autoStart: false,
    now: () => nowMs,
    getConfig: () => ({ extraUsage: false, warm5h: true, warm7d: true, dailyTimes: [] }),
    reportUsage: (call) => reported.push(call),
  });

  const first = await warm.runOnce();
  assert.equal(first.length, 2);
  assert.equal(first[0].warmed, true);
  assert.equal(first[1].warmed, false);
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 1);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].kind, "warmup");
  assert.equal(reported[0].model, model);
  assert.equal(reported[0].account, "zenmux");
  assert.equal(reported[0].status, 200);
  assert.equal(reported[0].input, 5);
  assert.equal(reported[0].output, 2);

  const stateText = await readFile(path.join(dir, "zenmux-warmup.json"), "utf8");
  assert.doesNotMatch(stateText, /sk-subs-key-1|mgmt-key-1|sk-subs-key-2|mgmt-key-2/);
  assert.match(stateText, /"zenmux:[0-9a-f]{12}"/);

  const second = await warm.runOnce();
  assert.equal(second.every((result) => !result.warmed), true);
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 1);
});

test("extra-usage guard, 402 no-fallback, and concurrent key locking", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zenmux-warmup-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowMs = localMs(2030, 5, 10, 10, 0);
  await writeFile(
    path.join(dir, "plugin-auth.json"),
    JSON.stringify({
      "zenmux": { key: "sk-subs-subscription-key", metadata: { managementKey: "platform-key" } },
    }),
  );

  const simExtra = simulateZenMux(t, []);
  const extra = controller({
    directory: dir,
    autoStart: false,
    now: () => nowMs,
    getConfig: () => ({ extraUsage: true, warm5h: true, warm7d: true, dailyTimes: ["10:00"] }),
  });
  assert.deepEqual(await extra.runOnce(), []);
  assert.equal(simExtra.calls.length, 0);

  const reported = [];
  const sim402 = simulateZenMux(
    t,
    [
      subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
      subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
    ],
    { responseStatus: 402 },
  );
  const failing = controller({
    directory: dir,
    autoStart: false,
    now: () => nowMs,
    getConfig: () => ({ extraUsage: false, warm5h: true, warm7d: false, dailyTimes: [] }),
    reportUsage: (call) => reported.push(call),
  });
  const result = await failing.runOnce();
  assert.equal(result[0].warmed, false);
  assert.equal(sim402.calls.filter((call) => call.path === responsesPath).length, 1);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].status, 402);
  assert.match(reported[0].error, /402/);

  const dirLock = await mkdtemp(path.join(os.tmpdir(), "zenmux-warmup-lock-"));
  t.after(() => rm(dirLock, { recursive: true, force: true }));
  const idleSub = subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs);
  const startedSub = subscription(quotaWindow(hoursFrom(nowMs, 5), 0.1), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs);
  const simLock = simulateZenMux(t, {
    "mgmt-lock": [idleSub, startedSub],
    "mgmt-other": [idleSub, startedSub],
  });
  const lockReports = [];
  const locking = controller({
    directory: dirLock,
    autoStart: false,
    now: () => nowMs,
    getConfig: () => ({ extraUsage: false, warm5h: true, warm7d: false, dailyTimes: [] }),
    reportUsage: (call) => lockReports.push(call),
  });
  locking.observe({ accountId: "zenmux", key: "sk-subs-lock", platformKey: "mgmt-lock", detail: idleSub });
  locking.observe({ accountId: "zenmux#dup1", key: "sk-subs-lock", platformKey: "mgmt-other", detail: idleSub });
  locking.observe({ accountId: "zenmux#dup2", key: "sk-subs-other", platformKey: "mgmt-lock", detail: idleSub });
  for (let i = 0; i < 60 && lockReports.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(lockReports.length, 1);
  assert.equal(simLock.calls.filter((call) => call.path === responsesPath).length, 1);
});

const builder = { accountId: "zenmux", key: "sk-subs-test", platformKey: "platform-key" };

test("manual warm-up works without a schedule and shares locks and cooldown with auto", async (t) => {
  const idle = subscription(quotaWindow(null), quotaWindow(null));
  const active = subscription(quotaWindow(hoursFrom(Date.now(), 5), 1));
  const sim = simulateZenMux(t, [idle, active, idle]);
  let config = {};
  const reports = [];
  const warm = controller({ getConfig: () => config, reportUsage: (entry) => reports.push(entry) });
  const first = warm.manual(builder);
  config = { warm5h: true, dailyTimes: ["10:00"] };
  warm.observe({ ...builder, detail: idle });
  assert.match((await warm.manual({ ...builder, key: "sk-subs-other" })).message, /skipped/i);
  assert.match((await first).message, /completed/i);
  assert.match((await warm.manual(builder)).message, /skipped/i);
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 1);
  assert.equal(sim.calls.filter((call) => call.path === detailPath).length, 3);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].account, builder.accountId);
});

test("manual warm-up rejects bad credentials and cancellation, skips Extra Usage and ineligible windows", async (t) => {
  const sim = simulateZenMux(t, [
    subscription(quotaWindow(hoursFrom(Date.now(), 5), 1)),
    subscription(quotaWindow(null), quotaWindow(null, 100)),
    subscription(),
  ]);
  let extraUsage = true;
  const warm = controller({ getConfig: () => ({ extraUsage }) });
  await assert.rejects(warm.manual({ ...builder, key: "sk-payg-test" }), /Builder/);
  await assert.rejects(warm.manual({ ...builder, platformKey: "" }), /Management Key/);
  assert.match((await warm.manual(builder)).message, /skipped/i);
  extraUsage = false;
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(warm.manual({ ...builder, signal: abort.signal }), /cancelled/);
  assert.equal(sim.calls.length, 0);
  assert.match((await warm.manual(builder)).message, /skipped/i);
  assert.match((await warm.manual(builder)).message, /skipped/i);
  const pending = warm.manual(builder);
  extraUsage = true;
  assert.match((await pending).message, /skipped/i);
  assert.equal(sim.calls.some((call) => call.path === responsesPath), false);
});

test("manual cancellation during model selection prevents the warm-up POST", async (t) => {
  const sim = simulateZenMux(t, [subscription()]);
  const abort = new AbortController();
  const warm = controller({
    catalog: {
      plans: async () => [{ planKey: "starter", models: [{ model_slug: model }] }],
      directory: async () => {
        abort.abort();
        return [{ id: model }];
      },
    },
  });
  await assert.rejects(warm.manual({ ...builder, signal: abort.signal }), /cancelled/);
  assert.deepEqual(sim.calls.map((call) => call.path), [detailPath]);
});

test("manual warm-up reports HTTP failure without exposing upstream text or retrying", async (t) => {
  const sim = simulateZenMux(t, [subscription()], { responseStatus: 402, responseBody: { error: builder.key } });
  await assert.rejects(controller({}).manual(builder), { message: "ZenMux refused warm-up request (HTTP 402)." });
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 1);
});

test("auth.usage triggers background auto warm-up when enabled without blocking usage return", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zenmux-warmup-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowMs = Date.now();
  const sim = simulateZenMux(t, [
    subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
    subscription(quotaWindow(null), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
    subscription(quotaWindow(hoursFrom(nowMs, 5), 0.1), quotaWindow(hoursFrom(nowMs, 40), 10), nowMs),
  ]);

  const reported = [];
  const { auth } = await ZenMux({
    directory: dir,
    magpie: {
      option: (_id, key) => key === "auto-warmup-5h",
      account: () => "zenmux",
      usage: (_id, call) => reported.push(call),
    },
  });

  const usage = await auth.usage(async () => ({
    type: "api",
    key: "sk-subs-subscription-key",
    metadata: { managementKey: "platform-key" },
  }));
  assert.equal(usage.windows.filter((window) => window.span).length, 2);

  for (let i = 0; i < 60 && reported.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reported.length, 1);
  assert.equal(reported[0].kind, "warmup");
  assert.equal(sim.calls.filter((call) => call.path === responsesPath).length, 1);
});
