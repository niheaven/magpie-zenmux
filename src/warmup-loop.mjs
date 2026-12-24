// Background auto warm-up controller: watches Builder accounts, starts an idle
// rolling window with one short request, persists its observations per account
// without storing credentials, and reports each warm-up request to Magpie.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { planOfKey } from "./constants.mjs";
import { allowedModels } from "./models.mjs";
import { fetchDetail } from "./usage.mjs";
import {
  WARM_INTERVAL_MS,
  WARMUP_MODELS,
  applyWarmupOutcome,
  dayStartPassed,
  inspectQuota,
  parseDailyTimes,
  planAccountWarmup,
} from "./warmup.mjs";

const TICK_MS = 60_000;
const INITIAL_DELAY_MS = 15_000;
const STATE_FILE = "zenmux-warmup.json";
const AUTH_FILE = "plugin-auth.json";

const keyText = (value) => (typeof value === "string" ? value.trim() : "");

export function accountStateKey(accountId, platformKey) {
  const hash = createHash("sha256").update(platformKey).digest("hex").slice(0, 12);
  return accountId + ":" + hash;
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readBuilderAccounts(directory, providerId = "zenmux") {
  if (!directory) return [];
  const authPath = path.join(directory, AUTH_FILE);
  let raw = null;
  for (const file of [authPath, authPath + ".bak"]) {
    try {
      raw = parseJsonObject(await readFile(file, "utf8"));
      if (raw) break;
    } catch {
      // Try the backup, then give up quietly.
    }
  }
  if (!raw) return [];

  const names = Object.keys(raw)
    .filter((name) => name === providerId || name.startsWith(providerId + "#"))
    .sort((a, b) => (a === providerId ? -1 : b === providerId ? 1 : a < b ? -1 : a > b ? 1 : 0));

  const accounts = [];
  for (const accountId of names) {
    const entry = raw[accountId];
    const key = keyText(entry?.key);
    const platformKey = keyText(entry?.metadata?.managementKey ?? entry?.metadata?.platformKey);
    if (!key || !platformKey) continue;
    if (planOfKey(key) !== "builder") continue;
    accounts.push({ accountId, key, platformKey });
  }
  return accounts;
}

async function loadWarmupState(statePath) {
  if (!statePath) return {};
  try {
    return parseJsonObject(await readFile(statePath, "utf8")) ?? {};
  } catch {
    return {};
  }
}

async function saveWarmupState(statePath, state) {
  if (!statePath) return;
  const dir = path.dirname(statePath);
  const temp = path.join(
    dir,
    "." + path.basename(statePath) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp",
  );
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, statePath);
  } catch {
    await unlink(temp).catch(() => {});
  }
}

function statesEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function executeWarmup({
  manualDetail,
  key,
  platformKey,
  extraUsage,
  signal,
  reportUsage,
  account,
  now,
  urls,
  catalog,
}) {
  if (extraUsage()) return { ok: false, skipped: true, reason: "extra-usage" };

  const [plans, models] = await Promise.all([catalog.plans(), catalog.directory()]);
  const detail = manualDetail ?? await fetchDetail(urls, platformKey, signal);
  const quota = inspectQuota(detail, now());
  if (!quota) return { ok: false, skipped: true, reason: "ineligible" };
  if (!quota.fiveHour.idle && !quota.sevenDay.idle) return { ok: true, skipped: true, after: detail };

  let allowed;
  try {
    allowed = allowedModels(plans, quota.tier, true);
  } catch {
    allowed = null;
  }
  if (manualDetail && !allowed) return { ok: false, error: "Cannot verify Builder model access." };
  const model = WARMUP_MODELS.find(
    (id) => (!allowed || allowed.has(id)) && models.some((entry) => entry.id === id),
  );
  if (!model) return { ok: false, error: "No warm-up model is available for this Builder plan." };
  if (extraUsage()) return { ok: false, skipped: true, reason: "extra-usage" };

  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (requestSignal.aborted) return { ok: false, skipped: true, reason: "aborted" };

  const startedAt = now();
  let response;
  try {
    response = await fetch(urls.openai + "/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      signal: requestSignal,
      redirect: "error",
      body: JSON.stringify({
        model,
        input: "Reply OK.",
        max_output_tokens: 32,
        store: false,
        stream: false,
      }),
    });
  } catch {
    const message = "Warm-up request failed or timed out.";
    reportUsage?.({
      kind: "warmup",
      model,
      status: 0,
      ms: Math.max(1, now() - startedAt),
      error: message,
      account,
    });
    return { ok: false, error: message, model };
  }

  const elapsed = Math.max(1, now() - startedAt);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const message = "ZenMux refused warm-up request (HTTP " + response.status + ").";
    reportUsage?.({
      kind: "warmup",
      model,
      status: response.status,
      ms: elapsed,
      error: message,
      account,
    });
    return { ok: false, status: response.status, error: message, model };
  }

  const result = await response.json().catch(() => null);
  if (!result || result.status === "failed" || result.error) {
    const message = "ZenMux did not complete the warm-up request.";
    reportUsage?.({
      kind: "warmup",
      model,
      status: response.status,
      ms: elapsed,
      error: message,
      account,
    });
    return { ok: false, status: response.status, error: message, model };
  }

  const usage = result?.usage ?? {};
  reportUsage?.({
    kind: "warmup",
    model,
    input: usage.input_tokens ?? usage.prompt_tokens ?? 0,
    output: usage.output_tokens ?? usage.completion_tokens ?? 0,
    status: response.status,
    ms: elapsed,
    account,
  });

  const after = await fetchDetail(urls, platformKey, signal).catch(() => null);
  return { ok: true, model, after };
}

function manualResult(result, signal) {
  if (signal?.aborted) throw new Error("Warm-up cancelled.");
  if (!result || result.error) throw new Error("Could not verify Builder warm-up eligibility.");
  if (result.warmed) return { message: "Builder warm-up completed." };
  if (result.outcome?.error) throw new Error(result.outcome.error);
  return { message: "Warm-up skipped. No eligible idle window or a warm-up is already in progress." };
}

export function createWarmupController({
  providerId = "zenmux",
  directory = "",
  urls,
  catalog,
  getConfig,
  reportUsage,
  now = Date.now,
  autoStart = true,
  initialDelayMs = INITIAL_DELAY_MS,
  tickMs = TICK_MS,
}) {
  const statePath = directory ? path.join(directory, STATE_FILE) : "";
  const activeKeys = new Set();
  let memoryState = {};
  let stateQueue = Promise.resolve();
  let lastPollMs = 0;
  let polling = false;
  let initialTimer = null;
  let intervalTimer = null;
  let stopped = false;

  async function readState() {
    return statePath ? loadWarmupState(statePath) : memoryState;
  }

  async function writeState(all) {
    if (statePath) await saveWarmupState(statePath, all);
    else memoryState = all;
  }

  function withStateLock(fn) {
    const run = stateQueue.then(fn, fn);
    stateQueue = run.catch(() => {});
    return run;
  }

  function currentConfig() {
    const raw = getConfig?.() ?? {};
    return {
      extraUsage: Boolean(raw.extraUsage),
      warm5h: Boolean(raw.warm5h),
      warm7d: Boolean(raw.warm7d),
      dailyTimes: parseDailyTimes(raw.dailyTimes),
    };
  }

  function enabled(cfg) {
    return !cfg.extraUsage && (cfg.warm5h || cfg.warm7d || cfg.dailyTimes.length > 0);
  }

  async function processAccount({ accountId, key, platformKey }, detail, signal, manualRun = false) {
    const cfg = manualRun ? { warm5h: true, warm7d: true } : currentConfig();
    if (!enabled(cfg)) return { warmed: false, skipped: true };
    if (!key || !platformKey) return { warmed: false, skipped: true };
    if (activeKeys.has(key) || activeKeys.has(platformKey)) return { warmed: false, skipped: true };

    activeKeys.add(key);
    activeKeys.add(platformKey);
    const stateKey = accountStateKey(accountId, platformKey);

    try {
      const currentDetail = detail ?? (await fetchDetail(urls, platformKey, signal).catch(() => null));
      if (!currentDetail) return { warmed: false, error: "subscription-read-failed" };

      const plan = await withStateLock(async () => {
        const all = await readState();
        const prev = all[stateKey] ?? null;
        const computed = planAccountWarmup(prev, currentDetail, cfg, now());
        if (computed.eligible && !statesEqual(prev, computed.next)) {
          all[stateKey] = computed.next;
          await writeState(all);
        }
        return computed;
      });

      if (!plan.shouldWarm || signal?.aborted) return { warmed: false };

      const outcome = await executeWarmup({
        manualDetail: manualRun ? currentDetail : undefined,
        key,
        platformKey,
        extraUsage: () => currentConfig().extraUsage,
        signal,
        reportUsage,
        account: accountId,
        now,
        urls,
        catalog,
      });

      if (outcome.skipped && !outcome.after) return { warmed: false, skipped: true };

      await withStateLock(async () => {
        const all = await readState();
        const base = all[stateKey] ?? plan.next;
        const updated = applyWarmupOutcome(base, plan.targets, outcome, plan.dailyKey, now());
        if (!statesEqual(all[stateKey], updated)) {
          all[stateKey] = updated;
          await writeState(all);
        }
      });

      return { warmed: Boolean(outcome.ok && !outcome.skipped), outcome };
    } finally {
      activeKeys.delete(key);
      activeKeys.delete(platformKey);
    }
  }

  async function manual({ accountId = providerId, key, platformKey, signal }) {
    if (planOfKey(key) !== "builder" || !keyText(platformKey)) {
      throw new Error("Warm-up requires a Builder key and a Management Key.");
    }
    if (signal?.aborted) throw new Error("Warm-up cancelled.");
    if (stopped || currentConfig().extraUsage) return { message: "Builder warm-up skipped." };
    const account = { accountId, key: keyText(key), platformKey: keyText(platformKey) };
    const result = await processAccount(account, null, signal, true).catch(() => null);
    return manualResult(result, signal);
  }

  async function runOnce(signal) {
    if (stopped || polling) return [];
    const cfg = currentConfig();
    if (!enabled(cfg)) return [];
    polling = true;
    lastPollMs = now();
    try {
      const accounts = await readBuilderAccounts(directory, providerId);
      const results = [];
      for (const account of accounts) {
        if (stopped || signal?.aborted) break;
        results.push(await processAccount(account, null, signal));
      }
      return results;
    } finally {
      polling = false;
    }
  }

  function observe({ accountId = providerId, key, platformKey, detail }) {
    const cfg = currentConfig();
    if (stopped || !enabled(cfg) || !key || !platformKey || !detail) return;
    void processAccount({ accountId, key, platformKey }, detail).catch(() => {});
  }

  function tick() {
    if (stopped || polling) return;
    const cfg = currentConfig();
    if (!enabled(cfg)) return;
    const current = now();
    const dueByInterval = lastPollMs === 0 || current - lastPollMs >= WARM_INTERVAL_MS;
    const dueByDaily = lastPollMs > 0 && dayStartPassed(cfg.dailyTimes, lastPollMs, current);
    if (dueByInterval || dueByDaily) {
      void runOnce().catch(() => {});
    }
  }

  if (autoStart && directory) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      tick();
    }, initialDelayMs);
    initialTimer.unref?.();

    intervalTimer = setInterval(tick, tickMs);
    intervalTimer.unref?.();
  }

  function stop() {
    stopped = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
  }

  return { runOnce, observe, manual, stop };
}
