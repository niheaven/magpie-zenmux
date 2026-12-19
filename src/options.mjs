import {
  DEFAULT_MODELS_DEV_ORIGIN,
  DEFAULT_ORIGIN,
  LOOPBACK_HOSTS,
} from "./constants.mjs";
import { isModelId, isRecord } from "./validation.mjs";
import { parseDailyTimes } from "./warmup.mjs";

const PLAN_OPTIONS = ["builder", "payg"];
const TOP_OPTIONS = [
  "origin",
  "modelsDevOrigin",
  "dailyWarmupTimes",
  "routing",
  "fallback",
  "passthrough",
];
const ROUTING_TYPES = ["priority", "order", "round_robin", "least_latency"];

/**
 * The upstream origin. HTTPS anywhere; plain HTTP only for a loopback address,
 * where the tests run their fake ZenMux.
 */
export function parseOrigin(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  const local = LOOPBACK_HOSTS.includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${label} must be an HTTPS origin (or an HTTP loopback origin for testing), without a path.`,
    );
  }
  return url.origin;
}

/** Every ZenMux endpoint, derived from the one configurable origin. */
export function endpoints(origin, modelsDevOrigin) {
  return {
    origin,
    modelsDev: modelsDevOrigin + "/api.json",
    openai: origin + "/api/v1",
    anthropic: origin + "/api/anthropic/v1",
    vertex: origin + "/api/vertex-ai/v1",
    models: origin + "/api/v1/models",
    vertexModels: origin + "/api/vertex-ai/v1beta/models",
    catalog: origin + "/api/frontend/model/available/list",
    plans: origin + "/api/subscription/public/get_all_plans",
    subscription: origin + "/api/v1/management/subscription/detail",
    balance: origin + "/api/v1/management/payg/balance",
    usage: origin + "/api/v1/management/usage",
    cost: origin + "/api/v1/management/cost",
  };
}

function allowlistOf(raw, planKey) {
  const value = raw[planKey];
  if (value === undefined) return { models: undefined };
  if (!isRecord(value)) throw new Error(`Option "${planKey}" must be an object.`);
  for (const key of Object.keys(value)) {
    if (key !== "models") throw new Error(`Unsupported option: ${planKey}.${key}.`);
  }
  if (value.models === undefined) return { models: undefined };
  if (!Array.isArray(value.models) || !value.models.every(isModelId)) {
    throw new Error(`${planKey}.models must be an array of "vendor/model" ids.`);
  }
  return { models: value.models };
}

function parseRouting(value) {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('Option "routing" must be an object.');
  for (const key of Object.keys(value)) {
    if (!["type", "primary_factor", "providers"].includes(key)) {
      throw new Error(`Unsupported option: routing.${key}.`);
    }
  }
  if (!ROUTING_TYPES.includes(value.type)) {
    throw new Error(`routing.type must be one of: ${ROUTING_TYPES.join(", ")}.`);
  }
  if (value.primary_factor !== undefined && (typeof value.primary_factor !== "string" || !value.primary_factor.trim())) {
    throw new Error("routing.primary_factor must be a non-empty string.");
  }
  if (
    value.providers !== undefined &&
    (!Array.isArray(value.providers) ||
      value.providers.length === 0 ||
      !value.providers.every((item) => typeof item === "string" && item.trim() !== ""))
  ) {
    throw new Error("routing.providers must be a non-empty array of provider names.");
  }
  if (value.type === "order" && value.providers === undefined) {
    throw new Error("routing.providers is required when routing.type is order.");
  }
  const routing = { type: value.type };
  if (value.primary_factor !== undefined) routing.primary_factor = value.primary_factor.trim();
  if (value.providers !== undefined) routing.providers = value.providers.map((item) => item.trim());
  return routing;
}

function parseFallback(value) {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return String(value);
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  throw new Error('Option "fallback" must be a non-empty string or boolean.');
}

function parsePassthrough(value) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error('Option "passthrough" must be a boolean.');
  return value;
}

/** The provider preferences object merged into chat and Responses request bodies. */
export function providerPreferences(options) {
  const preferences = {};
  if (options.routing !== undefined) preferences.routing = options.routing;
  if (options.fallback !== undefined) preferences.fallback = options.fallback;
  return Object.keys(preferences).length ? preferences : undefined;
}

/**
 * Plugin options are the plugin function's second argument (plugins.json
 * "options"). Unknown keys fail loudly instead of being silently ignored.
 */
export function loadOptions(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isRecord(raw)) throw new Error("Plugin options must be a JSON object.");
  const allowed = [...TOP_OPTIONS, ...PLAN_OPTIONS];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new Error(`Unsupported magpie-zenmux option: ${key}. Allowed: ${allowed.join(", ")}.`);
    }
  }
  return {
    origin: parseOrigin(raw.origin ?? DEFAULT_ORIGIN, "origin"),
    modelsDevOrigin: parseOrigin(
      raw.modelsDevOrigin ?? DEFAULT_MODELS_DEV_ORIGIN,
      "modelsDevOrigin",
    ),
    builder: allowlistOf(raw, "builder"),
    payg: allowlistOf(raw, "payg"),
    dailyWarmupTimes: parseDailyTimes(raw.dailyWarmupTimes),
    routing: parseRouting(raw.routing),
    fallback: parseFallback(raw.fallback),
    passthrough: parsePassthrough(raw.passthrough),
  };
}
