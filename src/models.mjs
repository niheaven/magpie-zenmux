// Turns a merged ZenMux catalogue entry into a Magpie model. Protocol choice
// prefers the model's native API and falls back to OpenAI Responses, then Chat
// Completions, when the frontend catalogue, which names the supported
// protocols, is unavailable.

import { modelCost, videoTag } from "./pricing.mjs";
import { isRecord, positiveInteger, text } from "./validation.mjs";

const PROTOCOLS = {
  chat: { npm: "@ai-sdk/openai-compatible", base: "openai" },
  responses: { npm: "@ai-sdk/openai", base: "openai" },
  messages: { npm: "@ai-sdk/anthropic", base: "anthropic" },
  gemini: { npm: "@ai-sdk/google", base: "vertex" },
  images: { npm: "@ai-sdk/openai-compatible", base: "openai" },
};

const PROTOCOL_API = {
  chat: "chat.completions",
  responses: "responses",
  messages: "messages",
  gemini: "gemini",
};

const CONVERSATION_APIS = Object.values(PROTOCOL_API);
const CONVERSATION_PROTOCOLS = ["responses", "messages", "gemini", "chat"];
const SEARCH_TOOL_PROTOCOLS = ["responses", "messages"];
const SERVICE_TIERS = ["auto", "standard_only"];
const MODALITY_NAMES = ["text", "image", "audio", "video", "pdf"];
const MINIMAX_V3 = /^minimax\/minimax-m(\d+)(?:[.-]|$)/u;

function preferredProtocol(id) {
  const lower = id.toLowerCase();
  if (lower.startsWith("anthropic/claude-")) return "messages";
  const minimax = MINIMAX_V3.exec(lower);
  if (minimax && Number(minimax[1]) >= 3) return "messages";
  if (lower.startsWith("openai/")) return "responses";
  if (lower.startsWith("google/")) return "gemini";
  return "responses";
}

/** The wire protocol for a chat model, or undefined when ZenMux serves none. */
export function chatProtocol(entry) {
  const supported = entry.supported_apis ?? [];
  const preferred = preferredProtocol(entry.id);
  if (supported.length === 0) return preferred;
  const order = [...new Set([preferred, "responses", "messages", "gemini", "chat"])];
  return order.find((candidate) => supported.includes(PROTOCOL_API[candidate]));
}

/** The model's other conversation protocols besides protocol, by AI SDK package. */
export function alsoProtocols(entry, protocol) {
  const supported = entry.supported_apis ?? [];
  return CONVERSATION_PROTOCOLS.filter(
    (candidate) => candidate !== protocol && supported.includes(PROTOCOL_API[candidate]),
  );
}

export function imageProtocol(entry) {
  const supported = entry.supported_apis ?? [];
  return ["gemini", "images", "imagen"].find((api) => supported.includes(api));
}

export function videoAPIs(entry) {
  const supported = entry.supported_apis ?? [];
  const out = [];
  if (supported.includes("videos")) out.push("videos");
  if (supported.includes("veo")) out.push("veo");
  return out;
}

export function isVideoModel(entry) {
  return (entry.outputs ?? []).includes("video") && videoAPIs(entry).length > 0;
}

/**
 * Which decision API answers a decisions-only model. The frontend names it;
 * when the catalogue does not, System One is tried first as the general one.
 */
export function decisionApi(entry) {
  const supported = entry.supported_apis ?? [];
  if (supported.includes("systemone")) return "systemone";
  if (supported.includes("decisions")) return "decisions";
  if (supported.some((api) => CONVERSATION_APIS.includes(api))) return undefined;
  return "systemone";
}

function kindOf(entry) {
  const outputs = entry.outputs ?? [];
  if (outputs.includes("text")) {
    const apis = entry.supported_apis ?? [];
    if (apis.includes("audio.transcriptions") && !apis.some((api) => CONVERSATION_APIS.includes(api))) {
      return "transcription";
    }
    return "chat";
  }
  if (outputs.includes("speech")) return "speech";
  // Bytedance audio generation models answer audio (and optionally a dubbed
  // video) through /api/v1/audio/generations; Magpie serves them as speech.
  if (outputs.includes("audio") && (entry.supported_apis ?? []).includes("audio.generations")) {
    return "speech";
  }
  if (outputs.includes("embeddings")) return "embedding";
  if (outputs.includes("rerank")) return "rerank";
  if (outputs.includes("transcription")) return "transcription";
  if (outputs.includes("decisions")) return "decision";
  if (outputs.includes("image")) return "image";
  if (outputs.includes("video")) return "video";
  return undefined;
}

// Magpie tells a plugin's transcription model by its id (transcribe, whisper,
// or mimo-...-asr) when the plugin gives no transcription output kind. Ids
// outside that rule get a local alias ending in -transcribe, which the
// transport maps back to the ZenMux slug.
function transcriptionKey(id) {
  const bare = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  if (
    bare.includes("whisper") ||
    bare.includes("transcribe") ||
    (bare.startsWith("mimo-") && (bare.endsWith("-asr") || bare.includes("-asr-")))
  ) {
    return id;
  }
  return id + "-transcribe";
}

function apiFor(protocol, id, urls) {
  const spec = PROTOCOLS[protocol];
  return { id, npm: spec.npm, url: urls[spec.base] };
}

function modalityFlags(list) {
  return Object.fromEntries(
    MODALITY_NAMES.map((kind) => [
      kind,
      list.includes(kind) || (kind === "pdf" && list.includes("file")),
    ]),
  );
}

function reasoningVariants(meta) {
  if (!meta || meta.id === undefined) return {};
  const options = Array.isArray(meta.reasoning_options) ? meta.reasoning_options : [];
  const efforts =
    options.find((option) => isRecord(option) && option.type === "effort" && Array.isArray(option.values))
      ?.values ?? [];
  return Object.fromEntries(
    efforts
      .filter((value) => typeof value === "string" && /^[a-z][a-z0-9_-]*$/i.test(value))
      .map((value) => [value, {}]),
  );
}

function interleavedOf(value) {
  if (typeof value === "boolean") return value;
  if (isRecord(value) && typeof value.field === "string" && value.field !== "") {
    return { field: value.field };
  }
  return false;
}

function discountTag(discount) {
  if (!(discount > 0 && discount < 1)) return undefined;
  const percent = Math.round((1 - discount) * 100);
  return percent > 0 && percent < 100 ? "-" + percent + "%" : undefined;
}

function metadataOf(metadata, id) {
  const candidate = metadata?.[id];
  return isRecord(candidate) ? candidate : undefined;
}

function buildModel(entry, { urls, metadata, providerID }, forcedKind) {
  const baseKind = kindOf(entry);
  const kind = forcedKind ?? baseKind;
  if (!kind) return undefined;
  let protocol;
  if (kind === "chat") {
    protocol = chatProtocol(entry);
    if (!protocol) return undefined;
  } else if (kind === "image") {
    if (!imageProtocol(entry)) return undefined;
    // ZenMux serves image models on the OpenAI Images API (/api/v1/images/...).
    // Magpie lists a plugin's image model for drawing only when its package is
    // OpenAI-compatible, which sends the images request to the plugin's base
    // with no chat translation; Gemini requests still go through routeGemini.
    protocol = "images";
  } else if (kind === "video") {
    if (videoAPIs(entry).length === 0) return undefined;
    protocol = "chat";
  } else {
    protocol = "chat";
  }

  const meta = metadataOf(metadata, entry.id) ?? {};
  const inputs = modalityFlags(entry.inputs ?? []);
  const outputs =
    kind === "speech"
      ? { ...modalityFlags([]), audio: true }
      : kind === "embedding" || kind === "rerank" || kind === "transcription"
        ? modalityFlags([])
        : modalityFlags(entry.outputs ?? []);
  const context = entry.context_length || positiveInteger(meta.limit?.context) || 0;
  const declaredOutput = entry.max_tokens || positiveInteger(meta.limit?.output) || 0;
  const reasoning = kind === "chat" && (entry.reasoning === true || meta.reasoning === true);

  const key =
    kind === "transcription"
      ? baseKind === "chat"
        ? entry.id + "-transcribe"
        : transcriptionKey(entry.id)
      : entry.id;
  const model = {
    id: key,
    providerID,
    name: entry.display_name || text(meta.name) || entry.id,
    api: apiFor(protocol, entry.id, urls),
    limit: {
      context,
      output: context > 0 && declaredOutput > 0 ? Math.min(context, declaredOutput) : declaredOutput,
    },
    capabilities: {
      ...(typeof meta.temperature === "boolean" ? { temperature: meta.temperature } : {}),
      reasoning,
      attachment: inputs.image || inputs.pdf,
      toolcall: kind === "chat" ? (meta.tool_call ?? true) !== false : false,
      input: inputs,
      output: outputs,
      interleaved: interleavedOf(meta.interleaved),
    },
    options: {},
    headers: {},
    status: "active",
    release_date: entry.publish_time || text(meta.release_date),
  };
  const cost =
    kind === "chat" || kind === "decision" || kind === "embedding" ? modelCost(entry) : undefined;
  if (cost) model.cost = cost;
  if (reasoning) model.variants = reasoningVariants(meta);
  if (kind === "decision") model.decides = true;
  // Magpie lists a model under /v1/models?kind=embedding,rerank, answers it on
  // /v1/embeddings or /v1/rerank and lets it join a route group of its kind by
  // what the plugin says first, before the id (m.serves, #10417): an id like
  // baai/bge-m3 shows nothing, so say it outright.
  if (kind === "embedding" || kind === "rerank") model.serves = kind;
  if (entry.free === true) model.free = true;
  const priceTag = kind === "video" ? videoTag(entry.pricings) : undefined;
  const tag = priceTag ?? (entry.free === true ? "Free" : discountTag(entry.discount));
  if (tag) model.tag = tag;
  const others = kind === "chat" ? alsoProtocols(entry, protocol) : [];
  if (others.length > 0) model.also = others.map((candidate) => PROTOCOLS[candidate].npm);
  if (
    kind === "chat" &&
    entry.free !== true &&
    entry.discount > 0 &&
    entry.discount < 1
  ) {
    model.rate = entry.discount;
    model.rateWas = 1;
  }
  if (kind === "chat" && (protocol === "chat" || protocol === "responses")) {
    model.serviceTiers = SERVICE_TIERS;
  }
  // Magpie forwards a client's web search tool only to marked models that serve
  // the Anthropic or Responses API, the protocols where ZenMux runs it hosted.
  if (
    kind === "chat" &&
    entry.web_search === true &&
    [protocol, ...others].some((candidate) => SEARCH_TOOL_PROTOCOLS.includes(candidate))
  ) {
    model.searchTool = true;
  }
  return model;
}

function planModelSet(plan) {
  if (!Array.isArray(plan?.models)) {
    throw new Error("ZenMux plan catalog: model entitlements are unavailable for this Builder tier.");
  }
  const limited = Array.isArray(plan.timeLimitedModels) ? plan.timeLimitedModels : [];
  return new Set(
    [...plan.models, ...limited]
      .map((row) => row?.model_slug)
      .filter((id) => typeof id === "string"),
  );
}

/**
 * Builder models allowed by the plan. With the account's Platform key and its
 * tier the tier's list is used; otherwise the intersection of every paid tier
 * is, or null when the plan catalog has no complete set of tiers.
 */
export function allowedModels(plans, tier, hasPlatformKey) {
  const byTier = new Map(plans.map((plan) => [text(plan?.planKey).toLowerCase(), plan]));
  if (hasPlatformKey) {
    const wanted = text(tier).toLowerCase();
    if (wanted === "free") return new Set();
    const plan = byTier.get(wanted);
    if (plan) return planModelSet(plan);
  }
  const paid = ["starter", "pro", "max", "ultra"].filter((key) => byTier.has(key));
  if (!paid.includes("max") || !paid.includes("ultra") || !(paid.includes("starter") || paid.includes("pro"))) {
    return null;
  }
  const sets = paid.map((key) => planModelSet(byTier.get(key)));
  return new Set([...sets[0]].filter((id) => sets.slice(1).every((set) => set.has(id))));
}

export function buildModels(entries, { urls, metadata, providerID, allowed, chatOnly = false }) {
  const models = {};
  for (const entry of entries) {
    if (allowed && !allowed.has(entry.id)) continue;
    const model = buildModel(entry, { urls, metadata, providerID });
    if (!model || (chatOnly && !model.capabilities.output.text)) continue;
    models[model.id] = model;
    if (
      !chatOnly &&
      kindOf(entry) === "chat" &&
      (entry.supported_apis ?? []).includes("audio.transcriptions")
    ) {
      const alias = buildModel(entry, { urls, metadata, providerID }, "transcription");
      if (alias && !models[alias.id]) models[alias.id] = alias;
    }
  }
  // Magpie exposes the first 24 models of a plugin list to agents by default
  // and draws them in that order (models.go firstMany), so a media-only or
  // decision model listed early sits among the conversation ones. Keep
  // conversation models first, media-only next, decision models last, each
  // in its original relative order.
  const rank = (model) => (model.decides ? 2 : model.capabilities.output.text ? 0 : 1);
  const order = Object.keys(models).sort((a, b) => rank(models[a]) - rank(models[b]));
  return Object.fromEntries(order.map((id) => [id, models[id]]));
}
