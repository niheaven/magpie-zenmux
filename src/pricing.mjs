import { isRecord } from "./validation.mjs";

const FLAT_KEY = {
  prompt: "prompt",
  completion: "completion",
  input_cache_read: "cache_read",
  input_cache_write: "cache_write",
};

function asPrice(value) {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function rowPrice(row) {
  if (!isRecord(row)) return undefined;
  if (typeof row.unit === "string" && row.unit !== "perMTokens") return undefined;
  if (row.currency !== undefined && String(row.currency).toLowerCase() !== "usd") {
    return undefined;
  }
  return asPrice(row.value);
}

/**
 * A base rate (the cheapest row that applies from zero prompt tokens). Rows
 * with a positive prompt_tokens threshold are long-context tiers and are left
 * out: Magpie takes one rate per kind for the whole use of a model.
 */
function isBaseRow(row) {
  const conditions = row.conditions;
  if (conditions === undefined || conditions === null) return true;
  if (!isRecord(conditions)) return false;
  const keys = Object.keys(conditions);
  if (keys.length === 0) return true;
  if (keys.some((key) => key !== "prompt_tokens")) return false;
  const limit = conditions.prompt_tokens;
  if (!isRecord(limit)) return false;
  if (limit.gt !== undefined || limit.lt !== undefined || limit.lte !== undefined) return false;
  if (limit.gte === undefined) return false;
  return Number(limit.gte) <= 0;
}

function cheapest(rows, pick) {
  const values = rows
    .filter((row) => rowPrice(row) !== undefined && pick(row))
    .map(rowPrice);
  return values.length > 0 ? Math.min(...values) : undefined;
}

function livePrice(pricings, fee) {
  const rows = pricings?.[fee];
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  return cheapest(rows, isBaseRow) ?? cheapest(rows, () => true);
}

function flatPrice(entry, fee) {
  const key = FLAT_KEY[fee];
  if (key === undefined) return undefined;
  const value = asPrice(entry.flat_prices?.[key]);
  return value === undefined ? undefined : value * (entry.discount ?? 1);
}

/** One per-million-token rate for a fee, from the live list or the detail row. */
export function feePrice(entry, fee) {
  return livePrice(entry.pricings, fee) ?? flatPrice(entry, fee);
}

const VIDEO_FEES = ["video", "audio_and_video"];
const VIDEO_UNITS = {
  perMTokens: "/M",
  millionTokens: "/M",
  perSecond: "/s",
  seconds: "/s",
};

function trimPrice(value) {
  return String(Number(value.toFixed(value >= 1 ? 2 : 4)));
}

/**
 * Magpie's tag for a video model: its USD price per second or per million
 * tokens as a range over its rows ("$0.05-0.1/s"). Undefined when the rows
 * name no single unit or carry no price.
 */
export function videoTag(pricings) {
  const byUnit = new Map();
  for (const fee of VIDEO_FEES) {
    for (const row of pricings?.[fee] ?? []) {
      if (!isRecord(row)) continue;
      if (row.currency !== undefined && String(row.currency).toLowerCase() !== "usd") continue;
      const unit = VIDEO_UNITS[row.unit];
      const value = asPrice(row.value);
      if (!unit || value === undefined) continue;
      const rates = byUnit.get(unit) ?? [];
      rates.push(value);
      byUnit.set(unit, rates);
    }
  }
  if (byUnit.size !== 1) return undefined;
  const [[unit, rates]] = [...byUnit];
  const low = trimPrice(Math.min(...rates));
  const high = trimPrice(Math.max(...rates));
  return "$" + low + (high === low ? "" : "-" + high) + unit;
}

/**
 * The model's reference price in USD per million tokens. ZenMux returns one
 * row per upstream provider, each already at its effective rate, so the
 * cheapest row is the price a call through the cheapest provider pays.
 */
export function modelCost(entry) {
  const input = feePrice(entry, "prompt");
  const output = feePrice(entry, "completion");
  if (input === undefined || output === undefined) return undefined;
  const read = feePrice(entry, "input_cache_read") ?? 0;
  const write =
    feePrice(entry, "input_cache_write") ??
    feePrice(entry, "input_cache_write_5_min") ??
    feePrice(entry, "input_cache_write_1_h") ??
    0;
  return { input, output, cache: { read, write } };
}
