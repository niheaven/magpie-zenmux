import { managementKey, signInMethod, zenmuxAuth } from "./src/authentication.mjs";
import { createCatalog } from "./src/catalog.mjs";
import { PLANS, PLANS_TTL_MS, PROVIDER, STATS_TTL_MS, USAGE_TTL_MS } from "./src/constants.mjs";
import { HttpError, createReader } from "./src/http.mjs";
import { allowedModels, buildModels } from "./src/models.mjs";
import { endpoints, loadOptions, providerPreferences } from "./src/options.mjs";
import { createLoader } from "./src/transport.mjs";
import {
  MISSING_MANAGEMENT,
  builderUsage,
  parseBalance,
  parseBalanceData,
  parseAccountCost,
  parseDetail,
  parseUserUsage,
  paygUsage,
  usageQuery,
  usageWindows,
} from "./src/usage.mjs";
import { accountStateKey, createWarmupController } from "./src/warmup-loop.mjs";

const STATS_WAIT_MS = 1_500;
const COST_COOLDOWN_MS = 2 * 60_000;

const EXTRA_USAGE_OPTION = {
  key: "extra-usage",
  label: "Extra Usage via ZenMux (Builder)",
  labels: { zh: "由 ZenMux 处理 Extra Usage（Builder）" },
  description:
    "Builder accounts only. Match the Extra Usage switch in the ZenMux console. On lets ZenMux handle overage on the subscription key. Off lets Magpie use the quota for routing.",
  descriptions: {
    zh: "仅对 Builder 账号生效。请与 ZenMux 控制台的 Extra Usage 开关保持一致。开启后，超额计费交给 ZenMux。关闭后，额度由 Magpie 用于路由。",
  },
  default: false,
  placement: "top",
};

const AUTO_WARMUP_7D_OPTION = {
  key: "auto-warmup-7d",
  label: "Auto warm-up 7-day window (Builder)",
  labels: { zh: "自动预热 7 天窗口（Builder）" },
  description:
    "Builder accounts only. Send one short request when the 7-day rolling window resets and has not started yet. Requires a matching Platform Key and Extra Usage turned off.",
  descriptions: {
    zh: "仅对 Builder 账号生效。7 天滚动窗口重置且尚未启动时，自动发送一条短请求以启动计时。需要同账号的 Platform Key，并先关闭 Extra Usage。",
  },
  confirm:
    "Automatic warm-up sends one short request using your Builder Key when the 7-day window resets and may use plan quota. Confirm both keys belong to the same account and Extra Usage is off in ZenMux.",
  confirms: {
    zh: "开启后，7 天窗口重置时将自动使用 Builder Key 发送一条短请求，可能消耗少量套餐额度。请确认两把 Key 来自同一账号，且 ZenMux 控制台的 Extra Usage 已关闭。",
  },
  default: false,
};

const AUTO_WARMUP_5H_OPTION = {
  key: "auto-warmup-5h",
  label: "Auto warm-up 5-hour window (Builder)",
  labels: { zh: "自动预热 5 小时窗口（Builder）" },
  description:
    "Builder accounts only. Send one short request when the 5-hour rolling window resets and has not started yet. Holds back before configured daily warm-up times.",
  descriptions: {
    zh: "仅对 Builder 账号生效。5 小时滚动窗口重置且尚未启动时，自动发送一条短请求以启动计时。临近每日定时预热时间前会自动暂缓。",
  },
  confirm:
    "Automatic warm-up sends one short request using your Builder Key when the 5-hour window resets and may use plan quota. Confirm both keys belong to the same account and Extra Usage is off in ZenMux.",
  confirms: {
    zh: "开启后，5 小时窗口重置时将自动使用 Builder Key 发送一条短请求，可能消耗少量套餐额度。请确认两把 Key 来自同一账号，且 ZenMux 控制台的 Extra Usage 已关闭。",
  },
  default: false,
};

const WARM_ACTION = {
  id: "warm-up",
  label: "Warm up now",
  labels: { zh: "立即预热" },
  confirm: "Send a short request using Builder quota? Confirm both keys belong to this account and Extra Usage is off in ZenMux.",
  confirms: { zh: "将发送一次短请求，可能消耗 Builder 额度。请确认两把密钥属于同一账号，且已在 ZenMux 关闭 Extra Usage。继续吗？" },
};

const CARD_ACTIONS = {
  builder: {
    id: "manage-subscription",
    label: "Manage subscription",
    labels: { zh: "管理订阅" },
    url: "https://zenmux.ai/platform/subscription",
  },
  payg: {
    id: "top-up",
    label: "Top up",
    labels: { zh: "充值" },
    url: "https://zenmux.ai/platform/pay-as-you-go",
  },
};

async function createProvider(input = {}, rawOptions = {}) {
  const options = loadOptions(rawOptions);
  const preferences = providerPreferences(options);
  const urls = endpoints(options.origin, options.modelsDevOrigin);
  const read = createReader();
  const catalog = createCatalog({ read, urls });
  const directory = typeof input?.directory === "string" ? input.directory : "";
  const magpie = input?.magpie;

  const listings = new Map();
  function listingState(key, platformKey) {
    const id = accountStateKey(PROVIDER.id, JSON.stringify([key, platformKey]));
    if (!listings.has(id)) {
      if (listings.size >= 64) listings.delete(listings.keys().next().value);
      listings.set(id, {});
    }
    return listings.get(id);
  }

  async function subscription(platformKey, state, refresh = false) {
    try {
      const { detail, fetchedAt } = await read(
        urls.subscription,
        platformKey,
        USAGE_TTL_MS,
        (body) => ({ detail: parseDetail(body), fetchedAt: Date.now() }),
        "subscription detail",
        { refresh },
      );
      const tier = detail.plan?.tier;
      if (typeof tier === "string" && tier.trim()) {
        const until = Date.parse(detail.plan.expires_at);
        state.tier = tier.trim();
        state.expires = Math.min(Number.isFinite(until) ? until : Infinity, fetchedAt + PLANS_TTL_MS);
      }
      return detail;
    } catch (error) {
      if (error instanceof HttpError && [401, 403].includes(error.status)) state.tier = undefined;
      throw error;
    }
  }

  async function builderTier(platformKey, state, refresh, warn) {
    if (!platformKey) return;
    const detail = await subscription(platformKey, state, refresh).catch(() => null);
    if (state.tier && Date.now() < state.expires) {
      if (!detail?.plan?.tier) warn("Builder tier unavailable, using cached tier");
      return state.tier;
    }
    warn("Builder tier unavailable, checking shared models");
  }

  async function accountUsage(platformKey, deadline, signal) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) return [];
    const readOne = async (dimension) => {
      try {
        return await read(
          urls.cost + "?" + usageQuery(dimension, undefined, "cost"),
          platformKey,
          STATS_TTL_MS,
          parseAccountCost,
          "account cost",
          { transientCooldownMs: COST_COOLDOWN_MS },
        );
      } catch (error) {
        // A rate limit applies to the account's management reads as a
        // whole: falling back to the usage endpoint right away only spends
        // another refused request.
        if (error instanceof HttpError && error.status === 429) return undefined;
        return read(
          urls.usage + "?" + usageQuery(dimension),
          platformKey,
          STATS_TTL_MS,
          parseUserUsage,
          "usage statistics",
        );
      }
    };
    // End only this card's wait. Other cards can reuse the pending reads.
    const stopped = Promise.withResolvers();
    const stop = () => stopped.resolve([]);
    const timer = setTimeout(stop, remaining);
    signal?.addEventListener("abort", stop, { once: true });
    const [today, month] = await Promise.race([
      Promise.allSettled([readOne("BIZ_DT"), readOne("BIZ_MTH")]),
      stopped.promise,
    ]).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    });
    if (!today) return [];
    return usageWindows(
      today.status === "fulfilled" ? today.value : undefined,
      month.status === "fulfilled" ? month.value : undefined,
    );
  }

  const withCardAction = (card, kind) => {
    if (magpie?.cardActions !== true) return card;
    const action = CARD_ACTIONS[kind];
    const actions = [{ id: action.id, label: action.label, labels: action.labels }];
    if (kind === "builder" && !extraUsage()) actions.push(WARM_ACTION);
    return { ...card, actions };
  };

  const optionOn = (key) => magpie?.option?.(PROVIDER.id, key) === true;
  const extraUsage = () => optionOn("extra-usage");
  const warm7d = () => optionOn("auto-warmup-7d");
  const warm5h = () => optionOn("auto-warmup-5h");

  const warmup = createWarmupController({
    providerId: PROVIDER.id,
    directory,
    urls,
    catalog,
    getConfig: () => ({
      extraUsage: extraUsage(),
      warm5h: warm5h(),
      warm7d: warm7d(),
      dailyTimes: options.dailyWarmupTimes,
    }),
    reportUsage: (call) => {
      try {
        magpie?.usage?.(PROVIDER.id, call);
      } catch {
        // An older host has no usage report hook.
      }
    },
  });

  return {
    async config(config) {
      config.provider ??= {};
      const provider = (config.provider[PROVIDER.id] ??= {});
      provider.name ??= PROVIDER.name;
      provider.website ??= PROVIDER.website;
      provider.npm ??= "@ai-sdk/openai-compatible";
      provider.api ??= urls.openai;
      provider.models ??= {};
      provider.decide = true;
      provider.deferredTools = true;
      // Native Responses compaction (Magpie #9588) depends on the model.
      // Magpie returns a rejected trigger to the client without a local summary.
      provider.compaction = true;
      if (options.passthrough) provider.passthrough = true;
    },

    provider: {
      id: PROVIDER.id,
      async models(provider, { auth, refresh = false } = {}) {
        if (!auth) return {};
        const { kind, key } = zenmuxAuth(auth);
        const platformKey = managementKey(auth);
        const state = listingState(key, platformKey);
        const warnings = [];
        const warn = (message) => warnings.push(message);
        const builder = kind === "builder";
        let note;
        const [entries, metadata, plans, tier] = await Promise.all([
          catalog.directory({ refresh, warn }),
          catalog.metadata(refresh ? { waitMs: 1_500 } : undefined),
          builder && catalog.plans({ refresh, warn }).catch((error) => {
            note = "ZenMux plan catalog is unavailable (" + error.message + "); listing every text model.";
          }),
          builder && builderTier(platformKey, state, refresh, warn),
        ]);
        let allowed = null;
        if (plans) {
          try {
            allowed = allowedModels(plans, tier, Boolean(platformKey));
            if (allowed === null) {
              note = "ZenMux plan catalog does not list complete Builder tiers; listing every text model.";
            }
          } catch {
            note = "ZenMux plan catalog could not filter models; listing every text model.";
          }
        }
        // A partial refresh still has new models. Magpie discards them if marked fellBack.
        const warning = warnings.sort().join(". ");
        if (warning && (refresh || warning !== state.warning)) console.warn("ZenMux: " + warning);
        state.warning = warning;

        const built = buildModels(entries, {
          urls,
          metadata,
          providerID: PROVIDER.id,
          allowed,
          chatOnly: kind === "builder" && allowed === null,
        });
        if (note) {
          built[Symbol.for("magpie.fellBack")] = true;
          built[Symbol.for("magpie.fellBackWhy")] = note;
        }
        return built;
      },
    },

    auth: {
      provider: PROVIDER.id,
      keysUrl: PROVIDER.keysUrl,
      maxConcurrency: PROVIDER.maxConcurrency,
      options: [EXTRA_USAGE_OPTION, AUTO_WARMUP_7D_OPTION, AUTO_WARMUP_5H_OPTION],
      methods: [signInMethod()],
      loader: (getAuth) => createLoader({ urls, getAuth, catalog, preferences }),
      async action(getAuth, _provider, { id, signal } = {}) {
        if (id === WARM_ACTION.id) {
          const auth = await getAuth();
          const { key, kind } = zenmuxAuth(auth);
          const platformKey = managementKey(auth);
          if (magpie?.cardActions !== true || kind !== "builder" || !platformKey || extraUsage()) {
            throw new Error("Warm-up requires Builder, a Management key and Extra Usage off.");
          }
          const accountId = magpie.account?.(PROVIDER.id) ?? PROVIDER.id;
          return warmup.manual({ accountId, key, platformKey, signal });
        }
        const action = Object.values(CARD_ACTIONS).find((candidate) => candidate.id === id);
        if (!action) throw new Error("Unknown ZenMux action: " + String(id));
        return { url: action.url, message: action.label };
      },
      async usage(getAuth, _provider, { signal } = {}) {
        const deadline = Date.now() + STATS_WAIT_MS;
        const auth = await getAuth();
        const status = { plan: PROVIDER.name, windows: [], signIn: "kept" };
        let kind;
        let key;
        try {
          ({ kind, key } = zenmuxAuth(auth));
          status.kind = PLANS[kind].quotaKind;
          status.plan = PLANS[kind].name;
        } catch (error) {
          return { ...status, signIn: "expired", error: error.message };
        }
        const platformKey = managementKey(auth);
        const state = listingState(key, platformKey);
        const { warning } = state;
        if (warning) status.windows.push({ name: "Model list", display: warning, aside: true });
        if (!platformKey) return { ...status, error: MISSING_MANAGEMENT };
        try {
          let card;
          let detail;
          if (kind === "payg") {
            const data = await read(urls.balance, platformKey, USAGE_TTL_MS, parseBalance, "PAYG balance");
            card = paygUsage(parseBalanceData(data));
          } else {
            detail = await subscription(platformKey, state);
            card = builderUsage(detail, extraUsage());
          }
          card.windows.push(...status.windows);
          const stats = await accountUsage(platformKey, deadline, signal);
          if (stats.length > 0) card.windows.push(...stats);
          if (detail) {
            warmup.observe({
              accountId: typeof magpie?.account === "function" ? magpie.account(PROVIDER.id) : PROVIDER.id,
              key,
              platformKey,
              detail,
            });
          }
          return withCardAction(card, kind);
        } catch (error) {
          return { ...status, error: error.message };
        }
      },
    },
    "chat.headers": async (input, output) => {
      if (input?.model?.providerID !== PROVIDER.id) return;
      output.headers["X-ZenMux-Prompt-Cache"] = "on";
    },
  };
}

export async function ZenMux(input = {}, pluginOptions = {}) {
  return createProvider(input, pluginOptions);
}
