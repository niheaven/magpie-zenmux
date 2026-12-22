import { allKeyPrefixes, PLANS, planOfKey, PROVIDER } from "./constants.mjs";

/**
 * The ZenMux account's plan and key. A key that matches neither plan's
 * prefixes is refused as an expired sign-in.
 */
export function zenmuxAuth(auth) {
  const raw = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : "";
  const kind = raw ? planOfKey(raw) : undefined;
  if (!kind) {
    throw Object.assign(
      new Error("Expected a ZenMux API key starting with " + allKeyPrefixes().join(" or ") + "."),
      { signIn: "expired" },
    );
  }
  return { kind, key: raw };
}

export function inferenceKey(auth) {
  return zenmuxAuth(auth).key;
}

/**
 * The Management API key is only ever read for quota and balance. It comes from
 * the sign-in prompt's metadata, or the environment when the prompt was left
 * blank. ZenMux documents personal Management API keys as sk-mg-v1-*; any non-empty key is accepted so key format changes do not block sign-in.
 */
export function managementKey(auth, env = process.env) {
  const metadata = auth?.metadata;
  const raw =
    (typeof metadata?.managementKey === "string" && metadata.managementKey.trim()) ||
    (typeof metadata?.platformKey === "string" && metadata.platformKey.trim()) ||
    (typeof env?.ZENMUX_MANAGEMENT_API_KEY === "string" && env.ZENMUX_MANAGEMENT_API_KEY.trim()) ||
    "";
  return raw;
}

export function signInMethod() {
  const prefixes = allKeyPrefixes();
  const shown = prefixes.map((prefix) => prefix + "…").join(" / ");
  const keyError = "Expected a ZenMux API key starting with " + prefixes.join(" or ") + ".";
  return {
    type: "api",
    label: PROVIDER.name + " API key (" + shown + ")",
    labels: { zh: PROVIDER.nameZh + " API Key（" + shown + "）" },
    placeholder: shown,
    // The key is asked as the first question so the sign-in flow asks for
    // the ZenMux API key before the optional Management key (keyAsked).
    prompts: [
      {
        type: "password",
        key: "apiKey",
        message: "ZenMux API key",
        messages: { zh: "ZenMux API Key" },
        placeholder: shown,
        validate: (value) => (planOfKey(typeof value === "string" ? value.trim() : "") ? null : keyError),
      },
      {
        type: "password",
        key: "managementKey",
        message: "Management API key (optional, only to view quota or balance; expected sk-mg-v1-* — other prefixes are accepted but may be rejected by ZenMux; leave blank to skip)",
        messages: { zh: "Management API Key（可选，仅用于查看额度或余额；应为 sk-mg-v1-*，其他前缀仍会接受但可能被 ZenMux 拒绝；留空跳过）" },
        placeholder: "sk-mg-v1-…",
        validate: (value) => {
          const key = typeof value === "string" ? value.trim() : "";
          if (key && !key.startsWith("sk-mg-v1-")) {
            console.warn("ZenMux management key does not start with sk-mg-v1-; continuing, but management reads may be rejected.");
          }
          return null;
        },
      },
    ],
    authorize(inputs, ctx) {
      const key = typeof inputs?.apiKey === "string" ? inputs.apiKey.trim() : "";
      const kind = planOfKey(key);
      if (!kind) return { type: "failed", error: keyError };
      // ctx.account comes with a Sign in again (Magpie plugins#2764): carry
      // over that account's saved Management key unless a new one is typed.
      const management =
        (typeof inputs?.managementKey === "string" ? inputs.managementKey.trim() : "") ||
        managementKey(ctx?.account, {});
      return { type: "success", key, metadata: { plan: PLANS[kind].name, ...(management ? { managementKey: management } : {}) } };
    },
  };
}
