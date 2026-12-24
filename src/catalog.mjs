import {
  DIRECTORY_TTL_MS,
  METADATA_TTL_MS,
  PLANS_TTL_MS,
} from "./constants.mjs";
import { isModelId, isRecord, positiveInteger, text } from "./validation.mjs";

function dataArray(body, label) {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new Error(`ZenMux ${label} returned an unexpected format.`);
  }
  return body.data;
}

function apiNames(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return list.map((item) => text(item).toLowerCase()).filter(Boolean);
}

function modalitiesOf(detail, live) {
  const inputs = Array.isArray(detail?.input_modalities) ? detail.input_modalities : live?.input_modalities;
  const outputs = Array.isArray(detail?.output_modalities) ? detail.output_modalities : live?.output_modalities;
  return {
    inputs: Array.isArray(inputs) ? inputs.filter((item) => typeof item === "string") : [],
    outputs: Array.isArray(outputs) ? outputs.filter((item) => typeof item === "string") : [],
  };
}

function flatPrices(detail) {
  if (!detail) return undefined;
  return {
    prompt: detail.pricing_prompt,
    completion: detail.pricing_completion,
    cache_read: detail.pricing_input_cache_read,
    cache_write: detail.pricing_input_cache_write,
  };
}

function freePriced(pricings) {
  if (!isRecord(pricings)) return false;
  const rows = [
    ...(Array.isArray(pricings.prompt) ? pricings.prompt : []),
    ...(Array.isArray(pricings.completion) ? pricings.completion : []),
  ];
  if (rows.length === 0) return false;
  return rows.every((row) => isRecord(row) && Number(row.value) === 0);
}

// ZenMux sends flags as booleans or 0/1 numbers depending on the endpoint.
function flagOff(value) {
  return value === false || Number(value) === 0;
}

function flagOn(value) {
  return value === true || Number(value) > 0;
}

function mergeEntry(live, detail) {
  const endpoints = Array.isArray(detail?.endpoints) ? detail.endpoints.filter(isRecord) : [];
  const { inputs, outputs } = modalitiesOf(detail, live);
  const discount = [detail?.pricing_discount, ...endpoints.map((entry) => entry.pricing_discount)]
    .map(Number)
    .find((value) => Number.isFinite(value) && value > 0 && value <= 1);
  return {
    id: live.id,
    // The frontend catalogue is the model directory's authority; a live list
    // fills a field only where the catalogue leaves it unset or zero.
    display_name: text(detail?.name) || text(live.display_name) || live.id,
    inputs,
    outputs,
    context_length: positiveInteger(detail?.context_length) ?? positiveInteger(live.context_length) ?? 0,
    max_tokens:
      positiveInteger(detail?.max_completion_tokens) ?? positiveInteger(live.max_tokens) ?? 0,
    reasoning: flagOn(detail?.supports_reasoning) || live.capabilities?.reasoning === true,
    publish_time: text(detail?.publish_time) || text(live.publish_time),
    supported_apis: [
      ...new Set([
        ...apiNames(detail?.suitable_api),
        ...endpoints.flatMap((entry) => [
          ...apiNames(entry.suitable_api),
          ...(Array.isArray(entry.adapters)
            ? entry.adapters.flatMap((adapter) => (isRecord(adapter) ? apiNames(adapter.api) : []))
            : []),
        ]),
        ...apiNames(live.supported_apis),
      ]),
    ],
    // Live price rows carry cache-write and long-context tiers the catalogue
    // lacks; the catalogue's flat prices remain the fallback.
    pricings: isRecord(live.pricings) ? live.pricings : undefined,
    flat_prices: flatPrices(detail),
    discount: discount ?? 1,
    web_search:
      (Array.isArray(live.pricings?.web_search) && live.pricings.web_search.length > 0) ||
      Number(detail?.pricing_web_search) > 0,
    free: detail?.isFree === true || flagOn(detail?.isFree) || freePriced(live.pricings),
    deleted: detail?.deleted === true || flagOn(detail?.deleted),
  };
}

// A model the frontend catalogue carries that neither live model list names
// (System One decision models, Bytedance audio generation models).
function detailEntry(detail) {
  return {
    id: text(detail.slug),
    display_name: text(detail.name) || text(detail.slug),
    input_modalities: Array.isArray(detail.input_modalities) ? detail.input_modalities : [],
    output_modalities: Array.isArray(detail.output_modalities) ? detail.output_modalities : [],
    context_length: positiveInteger(detail.context_length) ?? 0,
    max_tokens: positiveInteger(detail.max_completion_tokens) ?? 0,
    capabilities: { reasoning: flagOn(detail.supports_reasoning) },
    publish_time: text(detail.publish_time),
    pricings: undefined,
  };
}

/**
 * The OpenAI-compatible and Vertex-compatible live model lists together are
 * the authority: /api/v1/models covers OpenAI-protocol models, while
 * /api/vertex-ai/v1beta/models adds models ZenMux serves only on the Vertex
 * API (imagen and Gemini image models, veo video models). The frontend
 * catalogue adds protocol names (suitable_api) and flat prices when it
 * answers; when it does not, the live fields stand on their own.
 */
export function mergeDirectory(live, details) {
  const detailById = new Map();
  for (const detail of details) {
    const slug = text(detail?.slug);
    if (slug) detailById.set(slug, detail);
  }
  const models = [];
  const seen = new Set();
  for (const entry of live) {
    if (!isRecord(entry)) continue;
    const id = text(entry.id);
    if (!isModelId(id) || seen.has(id)) continue;
    seen.add(id);
    const detail = detailById.get(id);
    if (detail && flagOff(detail.visible)) continue;
    const merged = mergeEntry(entry, detail);
    if (!merged.deleted) models.push(merged);
  }
  for (const detail of details) {
    if (!isRecord(detail)) continue;
    const id = text(detail.slug);
    if (!isModelId(id) || seen.has(id)) continue;
    if (flagOff(detail.visible)) continue;
    seen.add(id);
    const merged = mergeEntry(detailEntry(detail), detail);
    if (!merged.deleted) models.push(merged);
  }
  return models;
}

const METADATA_RETRY_MS = 60_000;

export function createCatalog({ read, urls, now = Date.now }) {
  const lastSource = {};
  let lastDirectory;
  let lastPlans;
  let lastMetadata = {};
  let metadataPending;
  let metadataFailedAt = 0;

  const parseModels = (body) => dataArray(body, "model list").filter(isRecord);
  const parseVertexModels = (body) => {
    if (!isRecord(body) || !Array.isArray(body.models)) {
      throw new Error("ZenMux vertex model list returned an unexpected format.");
    }
    return body.models
      .filter(isRecord)
      .map((entry) => ({
        id: text(entry.name),
        display_name: text(entry.displayName) || text(entry.name),
        input_modalities: Array.isArray(entry.inputModalities) ? entry.inputModalities : [],
        output_modalities: Array.isArray(entry.outputModalities) ? entry.outputModalities : [],
        context_length: positiveInteger(entry.inputTokenLimit) ?? 0,
        max_tokens: positiveInteger(entry.outputTokenLimit) ?? 0,
        capabilities: { reasoning: entry.thinking === true },
        pricings: isRecord(entry.pricings) ? entry.pricings : undefined,
      }))
      .filter((entry) => isModelId(entry.id));
  };
  const parseDetails = (body) => dataArray(body, "model catalog").filter(isRecord);
  const parsePlans = (body) => dataArray(body, "plan catalog").filter(isRecord);
  const parseModelsDev = (body) => {
    if (!isRecord(body)) return {};
    const out = {};
    // models.dev catalogues a model twice: under zenmux (with ZenMux's own
    // limits and prices) and under its maker (openai, google, xai...). The
    // zenmux entry wins; a model ZenMux lists before models.dev's zenmux
    // catalogue has it still gets its maker's entry, keyed by ZenMux's id.
    const take = (prefix, models, win) => {
      if (!isRecord(models)) return;
      for (const [name, model] of Object.entries(models)) {
        if (!isRecord(model)) continue;
        const id = prefix === undefined ? name : prefix + "/" + name;
        if (win || !Object.hasOwn(out, id)) out[id] = model;
      }
    };
    take(undefined, body.zenmux?.models, true);
    for (const [provider, record] of Object.entries(body)) {
      if (provider === "zenmux") continue;
      const prefix = provider === "xai" ? "x-ai" : provider;
      take(prefix, isRecord(record) ? record.models : undefined, false);
    }
    return out;
  };

  async function readSource(source, parse, label, { refresh, warn }) {
    try {
      lastSource[source] = await read(urls[source], "", DIRECTORY_TTL_MS, parse, label, { refresh });
    } catch (error) {
      if (lastSource[source] === undefined) {
        if (source === "models") throw error;
        warn?.(label + " unavailable, omitted");
        return [];
      }
      warn?.(label + " unavailable, using cached data");
    }
    return lastSource[source];
  }

  async function directory(options = {}) {
    const [live, vertex, details] = await Promise.all([
      readSource("models", parseModels, "model list", options),
      readSource("vertexModels", parseVertexModels, "vertex model list", options),
      readSource("catalog", parseDetails, "frontend model catalog", options),
    ]);
    lastDirectory = mergeDirectory([...live, ...vertex], details);
    return lastDirectory;
  }

  /**
   * models.dev is a 7 MB document that only adds names, effort variants and
   * tool-calling flags. It is fetched in the background and waited on for a
   * short budget, so a slow models.dev never stalls a model listing; a later
   * listing sees the result.
   */
  async function metadata({ waitMs = 10_000 } = {}) {
    if (!metadataPending && now() - metadataFailedAt >= METADATA_RETRY_MS) {
      metadataPending = read(urls.modelsDev, "", METADATA_TTL_MS, parseModelsDev, "models.dev")
        .then((value) => {
          lastMetadata = value;
        })
        .catch(() => {
          // Supplementary only: live ZenMux entries stand on their own.
          metadataFailedAt = now();
        })
        .finally(() => {
          metadataPending = undefined;
        });
    }
    if (metadataPending && waitMs > 0) {
      let timer;
      await Promise.race([
        metadataPending,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
    }
    return lastMetadata;
  }

  async function plans({ refresh, warn } = {}) {
    try {
      lastPlans = await read(urls.plans, "", PLANS_TTL_MS, parsePlans, "plan catalog", { refresh });
    } catch (error) {
      if (!lastPlans) throw error;
      warn?.("Builder plan catalog unavailable, using cached plans");
    }
    return lastPlans;
  }

  function peek() {
    return lastDirectory;
  }

  return { directory, metadata, plans, peek };
}
