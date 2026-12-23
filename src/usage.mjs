import { PLANS } from "./constants.mjs";
import { getJson } from "./http.mjs";
import { isRecord, number, text } from "./validation.mjs";

const HOUR = 3600;
const PLAN_LABELS = { free: "Free", starter: "Starter", pro: "Starter", max: "Max", ultra: "Ultra" };
const ACCOUNT_WARNINGS = {
  monitored: "unusual usage detected, service remains available",
  abusive: "usage restrictions applied",
  suspended: "account suspended",
  banned: "account banned",
};

export const MISSING_MANAGEMENT =
  "Add a Management API key to this account to view quota or balance. Inference remains available.";

function isoTime(value) {
  if (typeof value !== "string" || value === "") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function parseDetail(body) {
  if (body?.success === false || !isRecord(body?.data)) {
    throw new Error("ZenMux subscription detail returned an unexpected format.");
  }
  return body.data;
}

export function parseBalance(body) {
  if (body?.success === false || !isRecord(body?.data)) {
    throw new Error("ZenMux PAYG balance returned an unexpected format.");
  }
  return body.data;
}

/** Uncached subscription detail, for warm-up decisions that must be fresh. */
export async function fetchDetail(urls, platformKey, signal) {
  return parseDetail(
    await getJson(urls.subscription, platformKey, "subscription detail", {
      signal,
      timeout: 15_000,
    }),
  );
}

export function parseBalanceData(data) {
  const credits = number(data?.total_credits);
  if (credits === undefined) {
    throw new Error("ZenMux PAYG balance returned no total_credits.");
  }
  if (typeof data?.currency === "string" && data.currency.toLowerCase() !== "usd") {
    throw new Error("ZenMux PAYG balance is not in USD.");
  }
  return credits;
}

function formatFlows(value) {
  return value.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function quotaWindow(name, span, value, extraUsage) {
  if (!isRecord(value)) return undefined;
  const amount = number(value.used_flows);
  const limit = number(value.max_flows);
  const percentage = number(value.usage_percentage);
  const ratio = percentage ?? (limit > 0 && amount !== undefined ? amount / limit : undefined);
  if (ratio === undefined) return undefined;
  const resetsAt = isoTime(value.resets_at);
  return {
    name,
    span,
    used: Math.round(Math.max(0, ratio) * 10000) / 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(limit !== undefined ? { limit } : {}),
    unit: "Flows",
    ...(amount !== undefined && limit !== undefined
      ? { display: formatFlows(amount) + " / " + formatFlows(limit) + " Flows" }
      : {}),
    credits: extraUsage,
    aside: extraUsage,
  };
}

export function builderUsage(detail, extraUsage) {
  const tier = text(detail?.plan?.tier).toLowerCase();
  const until = isoTime(detail?.plan?.expires_at);
  const windows = [
    quotaWindow("5 hours", 5 * HOUR, detail?.quota_5_hour, extraUsage),
    quotaWindow("7 days", 7 * 24 * HOUR, detail?.quota_7_day, extraUsage),
  ].filter(Boolean);

  for (const [name, quota] of [
    ["5h details", detail?.quota_5_hour],
    ["7d details", detail?.quota_7_day],
  ]) {
    const remaining = number(quota?.remaining_flows);
    const usedUsd = number(quota?.used_value_usd);
    const parts = [];
    if (remaining !== undefined) parts.push(`${formatFlows(remaining)} Flows left`);
    if (usedUsd !== undefined) parts.push(`${formatUsd(usedUsd)} equivalent used`);
    if (parts.length) windows.push({ name, display: parts.join(" · "), aside: true });
  }

  const warnings = [];
  const status = text(detail?.account_status);
  if (Object.hasOwn(ACCOUNT_WARNINGS, status)) {
    warnings.push("ZenMux account status: " + status + " (" + ACCOUNT_WARNINGS[status] + ").");
  } else if (status !== "" && status !== "healthy") {
    warnings.push("ZenMux reported an unrecognized account status. Check the ZenMux console.");
  }
  const base = number(detail?.base_usd_per_flow);
  const effective = number(detail?.effective_usd_per_flow);
  if (base > 0 && effective > base) {
    warnings.push("ZenMux is applying a higher Flow rate ($" + effective + " per Flow).");
  }
  if (warnings.length > 0) {
    windows.push({ name: "Account status", display: warnings.join(" "), aside: true });
  }

  const resets = detail?.quota_5_hour?.remaining_resets;
  const quotaRead = windows.some((window) => window.span !== undefined);
  return {
    kind: PLANS.builder.quotaKind,
    plan: Object.hasOwn(PLAN_LABELS, tier)
      ? "Builder · " + PLAN_LABELS[tier]
      : PLANS.builder.name,
    ...(until ? { until } : {}),
    windows,
    signIn: "kept",
    ...(Number.isInteger(resets) && resets >= 0
      ? { resets: { count: resets, byWindow: true, fiveHour: resets, ...(until ? { until } : {}) } }
      : {}),
    ...(quotaRead ? {} : { error: "ZenMux did not return rolling quota data." }),
  };
}

/**
 * ZenMux's account usage statistics (GET /api/v1/management/usage, type=usage).
 * Unlike the platform-wide statistics endpoints, this is the account's own
 * token and request count for one day, month or hour.
 */
export function parseUserUsage(body) {
  const data = body?.data;
  if (body?.success === false || !isRecord(data)) {
    throw new Error("ZenMux usage statistics returned an unexpected format.");
  }
  const requests = Number(data.requestCounts);
  const tokens = Number(data.tokensTotal);
  if (!Number.isFinite(requests) || !Number.isFinite(tokens)) {
    throw new Error("ZenMux usage statistics returned no counts.");
  }
  return { requests, tokens };
}

/**
 * ZenMux's account cost summary (GET /api/v1/management/cost, type=cost).
 * Needs a personal Management API key (sk-mg-v1-*); the summary carries the
 * USD cost alongside the request and token counts for the same period.
 */
export function parseAccountCost(body) {
  const summary = body?.data?.summary;
  if (body?.success === false || !isRecord(summary)) {
    throw new Error("ZenMux account cost returned an unexpected format.");
  }
  const requests = Number(summary.requestCounts ?? 0);
  const tokens = Number(summary.totalTokens ?? 0);
  const cost =
    summary.totalCost === null || summary.totalCost === undefined || summary.totalCost === ""
      ? undefined
      : Number(summary.totalCost);
  if (!Number.isFinite(requests) || !Number.isFinite(tokens) || (cost !== undefined && !Number.isFinite(cost))) {
    throw new Error("ZenMux account cost returned invalid counts.");
  }
  return { ...(cost !== undefined ? { cost } : {}), requests, tokens };
}

/** Query for one UTC day (BIZ_DT) or month (BIZ_MTH). */
export function usageQuery(dimension, now = new Date(), type = "usage") {
  const day = now.toISOString().slice(0, 10).replace(/-/g, "");
  if (dimension === "BIZ_MTH") {
    return `type=${type}&query_dimension=BIZ_MTH&query_time=${day.slice(0, 6)}`;
  }
  return `type=${type}&query_dimension=BIZ_DT&query_time=${day}`;
}

function compact(value) {
  return value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
}

function formatUsd(value) {
  const digits = value >= 1 ? 2 : value >= 0.01 ? 4 : 6;
  return "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits });
}

/** Display-only Magpie usage windows for today's and this month's usage. */
export function usageWindows(today, month) {
  return [
    ["Today", today],
    ["This month", month],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => ({
      name,
      display: [
        ...(typeof value.cost === "number" ? [formatUsd(value.cost)] : []),
        `${value.requests.toLocaleString("en-US")} requests`,
        `${compact(value.tokens)} tokens`,
      ].join(" · "),
      aside: true,
    }));
}

export function paygUsage(credits) {
  const money = credits.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  // A wallet window's numeric balance is what Magpie routes and caps by; the
  // card, CLI and TUI show balanceText as the figure (two decimals, as ZenMux's
  // console writes the USD balance).
  return {
    kind: PLANS.payg.quotaKind,
    plan: PLANS.payg.name,
    signIn: "kept",
    // Report the same amount at the top level as balance-only providers do;
    // Magpie's BalanceRepeated / balanceRepeated hides the duplicate when the
    // string matches the wallet window's balance.
    balance: money,
    // Magpie keeps quota history for windows without a family and would plot
    // this wallet as a flat 100%-left line; family keeps it out of the curve
    // while routing still reads the window's balance.
    windows: [{ name: "Balance", family: "ZenMux", balance: credits, unit: "USD", balanceText: money }],
  };
}
