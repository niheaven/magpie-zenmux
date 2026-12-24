import { createHash } from "node:crypto";
import { METADATA_TIMEOUT_MS, RATE_LIMIT_COOLDOWN_MS } from "./constants.mjs";

const CACHE_LIMIT = 64;
// Magpie allows eight seconds for directory, plans and subscription reads combined.
const REFRESH_TIMEOUT_MS = 2_250;

class RequestTimeout extends Error {
  constructor(url, label) {
    super(`ZenMux ${label} request to ${new URL(url).host} timed out; retry later.`);
  }
}

/** A non-2xx answer from a metadata endpoint; the status stays available. */
export class HttpError extends Error {
  constructor(status, message, retryAfterMs) {
    super(message);
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMsOf(response) {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function failureHint(status, key) {
  if (key && (status === 401 || status === 403)) {
    return " Check this account's Management API key.";
  }
  if (status === 422 || status === 429) return " Retry later.";
  return "";
}

/**
 * One raw JSON GET: no cache, no retries, no redirects. Every metadata request
 * in the plugin goes through here so timeout, auth-header and error wording
 * stay in one place.
 */
export async function getJson(
  url,
  key,
  label,
  { signal, timeout = METADATA_TIMEOUT_MS, fetchImpl = (...args) => fetch(...args) } = {},
) {
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      signal: combined,
      redirect: "error",
    });
  } catch (error) {
    const host = new URL(url).host;
    if (timeoutSignal.aborted || error?.name === "TimeoutError") throw new RequestTimeout(url, label);
    if (error?.name === "AbortError") {
      throw new Error(`ZenMux ${label} request to ${host} timed out; retry later.`);
    }
    throw new Error(
      `ZenMux ${label} request to ${host} could not be reached; check the provider proxy or try again.`,
    );
  }
  if (!response.ok) {
    const retryAfterMs = response.status === 429 ? retryAfterMsOf(response) : undefined;
    await response.body?.cancel().catch(() => {});
    throw new HttpError(
      response.status,
      `ZenMux ${label} returned HTTP ${response.status}.${failureHint(response.status, key)}`,
      retryAfterMs,
    );
  }
  try {
    return await response.json();
  } catch (error) {
    if (timeoutSignal.aborted || error?.name === "TimeoutError") throw new RequestTimeout(url, label);
    throw new Error(`ZenMux ${label} returned invalid JSON.`);
  }
}

/**
 * Cached JSON GET reader for catalogue reads. Successes are cached per URL and
 * key, concurrent reads of one entry share a request. A rate-limited (429)
 * failure is kept until its Retry-After (or a short cooldown), so a throttled
 * Management API is not asked again on every read. Callers can also opt into
 * a cooldown for timeouts and server errors.
 */
export function createReader({ now = Date.now, timeout = METADATA_TIMEOUT_MS } = {}) {
  const cache = new Map();

  return async function read(
    url,
    key,
    ttl,
    parse,
    label = key ? "management API" : "model catalog",
    { transientCooldownMs = 0, refresh = false } = {},
  ) {
    const id = digest([url, key ?? ""]);
    let entry = cache.get(id);
    const waitMs = refresh ? Math.min(timeout, REFRESH_TIMEOUT_MS) : timeout;
    if (entry?.pending) {
      if (!refresh) return entry.pending;
      // A shared request may have started with the longer ordinary timeout.
      let timer;
      try {
        return await Promise.race([
          entry.pending,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new RequestTimeout(url, label)), waitMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (entry && now() < entry.until) {
      if (entry.error) throw entry.error;
      if (!refresh) return entry.value;
    }
    if (!entry) {
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      entry = { until: 0 };
      cache.set(id, entry);
    }
    entry.until = 0;
    entry.error = undefined;
    entry.pending = (async () => {
      try {
        const body = await getJson(url, key, label, { timeout: waitMs });
        const value = parse(body);
        entry.value = value;
        entry.error = undefined;
        entry.until = now() + ttl;
        return value;
      } catch (error) {
        const serverError = error instanceof HttpError && error.status >= 500 && error.status < 600;
        if (error instanceof HttpError && error.status === 429) {
          entry.error = error;
          entry.until = now() + (error.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
        } else if (transientCooldownMs && (error instanceof RequestTimeout || serverError)) {
          entry.error = error;
          entry.until = now() + transientCooldownMs;
        }
        throw error;
      }
    })().finally(() => {
      entry.pending = undefined;
    });
    return entry.pending;
  };
}
