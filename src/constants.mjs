// ZenMux has one account and one key per billing plan. A single provider
// serves both: the key prefix tells which plan an account is on.

export const PROVIDER = Object.freeze({
  id: "zenmux",
  name: "ZenMux",
  nameZh: "ZenMux",
  website: "https://zenmux.ai",
  keysUrl: "https://zenmux.ai/platform/api-keys",
  maxConcurrency: 10,
});

// Magpie's quota kind reported by auth.usage (#10794): a key-bought plan or
// a prepaid wallet.
export const PLANS = Object.freeze({
  builder: Object.freeze({
    name: "Builder Plan",
    quotaKind: "plan",
    prefixes: Object.freeze(["sk-subs-", "sk-ss-v1-"]),
  }),
  payg: Object.freeze({
    name: "Pay As You Go",
    quotaKind: "balance",
    prefixes: Object.freeze(["sk-payg-", "sk-ai-v1-"]),
  }),
});

/** The plan kind a ZenMux API key belongs to, or undefined for any other key. */
export function planOfKey(key) {
  const value = typeof key === "string" ? key.trim() : "";
  for (const [kind, plan] of Object.entries(PLANS)) {
    if (
      plan.prefixes.some(
        (prefix) => value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/u.test(value.slice(prefix.length)),
      )
    ) {
      return kind;
    }
  }
  return undefined;
}

/** Every prefix a ZenMux API key may start with. */
export function allKeyPrefixes() {
  return Object.values(PLANS).flatMap((plan) => [...plan.prefixes]);
}

export const DEFAULT_ORIGIN = "https://zenmux.ai";
export const DEFAULT_MODELS_DEV_ORIGIN = "https://models.dev";
export const LOOPBACK_HOSTS = Object.freeze(["127.0.0.1", "localhost", "[::1]"]);

export const DIRECTORY_TTL_MS = 5 * 60_000;
export const METADATA_TTL_MS = 30 * 60_000;
export const PLANS_TTL_MS = 30 * 60_000;
export const USAGE_TTL_MS = 5 * 60_000;
export const STATS_TTL_MS = 15 * 60_000;
export const RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;
export const METADATA_TIMEOUT_MS = 20_000;
