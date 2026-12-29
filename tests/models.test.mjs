import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedModels,
  buildModels,
  chatProtocol,
  decisionApi,
  imageProtocol,
  isVideoModel,
  videoAPIs,
} from "../src/models.mjs";

const URLS = {
  origin: "https://z.test",
  openai: "https://z.test/api/v1",
  anthropic: "https://z.test/api/anthropic/v1",
  vertex: "https://z.test/api/vertex-ai/v1",
};
const PROVIDER = "zenmux";

const entry = (id, extra = {}) => ({
  id,
  display_name: "Name: " + id,
  inputs: ["text"],
  outputs: ["text"],
  context_length: 128_000,
  max_tokens: 32_000,
  reasoning: false,
  publish_time: "2026-01-01",
  supported_apis: [],
  discount: 1,
  ...extra,
});

test("protocol preference follows the model family when the catalogue names none", () => {
  assert.equal(chatProtocol(entry("anthropic/claude-opus-5.5")), "messages");
  assert.equal(chatProtocol(entry("minimax/minimax-m3")), "messages");
  assert.equal(chatProtocol(entry("minimax/minimax-m2.7")), "responses");
  assert.equal(chatProtocol(entry("openai/gpt-5.5")), "responses");
  assert.equal(chatProtocol(entry("google/gemini-3.8-flash")), "gemini");
  assert.equal(chatProtocol(entry("deepseek/deepseek-v4.1-flash")), "responses");
  assert.equal(chatProtocol(entry("z-ai/glm-5.4")), "responses");
});

test("supported_apis overrides the family preference and can exclude a model", () => {
  assert.equal(
    chatProtocol(entry("anthropic/claude-opus-5.5", { supported_apis: ["chat.completions"] })),
    "chat",
  );
  assert.equal(
    chatProtocol(entry("deepseek/deepseek-v4.1-flash", { supported_apis: ["chat.completions"] })),
    "chat",
  );
  assert.equal(
    chatProtocol(entry("anthropic/claude-opus-5.5", { supported_apis: ["messages", "responses"] })),
    "messages",
  );
  assert.equal(
    chatProtocol(entry("z-ai/glm-5.4", { supported_apis: ["chat.completions", "messages"] })),
    "messages",
  );
  assert.equal(
    chatProtocol(entry("z-ai/glm-5.4", { supported_apis: ["chat.completions"] })),
    "chat",
  );
  assert.equal(chatProtocol(entry("deepseek/deepseek-v4.1-flash", { supported_apis: ["responses"] })), "responses");
  assert.equal(chatProtocol(entry("weird/model", { supported_apis: ["videos"] })), undefined);
});

test("only Responses and Messages models with web search pricing are marked searchTool", () => {
  const models = buildModels(
    [
      entry("openai/gpt-5.5", { web_search: true }),
      entry("anthropic/claude-opus-5.5", { web_search: true }),
      entry("google/gemini-3.8-flash", { web_search: true }),
      entry("z-ai/glm-5.4", { web_search: true }),
      entry("deepseek/deepseek-v4.1-flash", { web_search: true, supported_apis: ["chat.completions"] }),
      entry("moonshotai/kimi-k2.5", { web_search: false }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  assert.equal(models["openai/gpt-5.5"].searchTool, true);
  assert.equal(models["anthropic/claude-opus-5.5"].searchTool, true);
  assert.equal(models["z-ai/glm-5.4"].searchTool, true);
  assert.equal(models["google/gemini-3.8-flash"].searchTool, undefined);
  assert.equal(models["deepseek/deepseek-v4.1-flash"].searchTool, undefined);
  assert.equal(models["moonshotai/kimi-k2.5"].searchTool, undefined);
});

test("buildModels maps protocols to Magpie api urls", () => {
  const models = buildModels([entry("deepseek/deepseek-v4.1-flash"), entry("anthropic/claude-opus-5.5"), entry("google/gemini-3.8-flash")], {
    urls: URLS,
    metadata: {},
    providerID: PROVIDER,
  });
  assert.deepEqual(models["deepseek/deepseek-v4.1-flash"].api, {
    id: "deepseek/deepseek-v4.1-flash",
    npm: "@ai-sdk/openai",
    url: URLS.openai,
  });
  assert.deepEqual(models["anthropic/claude-opus-5.5"].api, {
    id: "anthropic/claude-opus-5.5",
    npm: "@ai-sdk/anthropic",
    url: URLS.anthropic,
  });
  assert.deepEqual(models["google/gemini-3.8-flash"].api, {
    id: "google/gemini-3.8-flash",
    npm: "@ai-sdk/google",
    url: URLS.vertex,
  });
});

test("model limits, name and cost come from the entry and the live price rows", () => {
  const models = buildModels(
    [
      entry("deepseek/deepseek-v4.1-flash", {
        display_name: "DeepSeek V4.1 Flash",
        context_length: 1_000_000,
        max_tokens: 384_000,
        pricings: {
          prompt: [{ value: 0.075, unit: "perMTokens", currency: "USD" }],
          completion: [{ value: 0.3, unit: "perMTokens", currency: "USD" }],
        },
      }),
      entry("tiny/model", { context_length: 8_000, max_tokens: 32_000 }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  const ds = models["deepseek/deepseek-v4.1-flash"];
  assert.equal(ds.name, "DeepSeek V4.1 Flash");
  assert.equal(ds.limit.context, 1_000_000);
  assert.equal(ds.limit.output, 384_000);
  assert.deepEqual(ds.cost, { input: 0.075, output: 0.3, cache: { read: 0, write: 0 } });
  assert.equal(ds.providerID, PROVIDER);
  assert.equal(models["tiny/model"].limit.output, 8_000);
  assert.equal(models["tiny/model"].cost, undefined);
});

test("free and discounted models carry a Magpie free flag and tag", () => {
  const models = buildModels(
    [
      entry("z-ai/glm-4.7-flash-free", { free: true, discount: 1 }),
      entry("deepseek/deepseek-v4.1-flash", { discount: 0.5 }),
      entry("inclusionai/ling-3.2-air", { discount: 0.28 }),
      entry("openai/gpt-5.5", { discount: 1 }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  assert.equal(models["z-ai/glm-4.7-flash-free"].free, true);
  assert.equal(models["z-ai/glm-4.7-flash-free"].tag, "Free");
  assert.equal(models["deepseek/deepseek-v4.1-flash"].free, undefined);
  assert.equal(models["deepseek/deepseek-v4.1-flash"].tag, "-50%");
  assert.equal(models["inclusionai/ling-3.2-air"].tag, "-72%");
  assert.equal(models["openai/gpt-5.5"].tag, undefined);
});

test("video models carry a per-second or per-token price tag", () => {
  const models = buildModels(
    [
      entry("alibaba/happywan-prime", {
        outputs: ["video"],
        supported_apis: ["videos"],
        pricings: {
          video: [
            { value: 0.068, unit: "perSecond", currency: "USD" },
            { value: 0.28, unit: "perSecond", currency: "USD" },
          ],
          audio_and_video: [{ value: 0.14, unit: "perSecond", currency: "USD" }],
        },
      }),
      entry("bytedance/doubao-seedance-2.5-flash", {
        outputs: ["video"],
        supported_apis: ["videos"],
        pricings: { video: [{ value: 3.78, unit: "perMTokens", currency: "USD" }] },
      }),
      entry("x/no-price", { outputs: ["video"], supported_apis: ["videos"], discount: 0.5 }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  assert.equal(models["alibaba/happywan-prime"].tag, "$0.068-0.28/s");
  assert.equal(models["bytedance/doubao-seedance-2.5-flash"].tag, "$3.78/M");
  assert.equal(models["x/no-price"].tag, "-50%");
});

test("metadata falls back to the maker's models.dev entry for a model zenmux lacks", () => {
  const models = buildModels([entry("openai/gpt-6.3-astra", { reasoning: true })], {
    urls: URLS,
    providerID: PROVIDER,
    metadata: {
      "openai/gpt-6.3-astra": {
        id: "gpt-6.3-astra",
        tool_call: true,
        temperature: false,
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
      },
    },
  });
  const model = models["openai/gpt-6.3-astra"];
  assert.equal(model.capabilities.toolcall, true);
  assert.equal(model.capabilities.temperature, false);
  assert.deepEqual(model.variants, { low: {}, high: {} });
});

test("other supported protocols become also, and discounted models carry rate and rateWas", () => {
  const models = buildModels(
    [
      entry("anthropic/claude-opus-5.5", {
        supported_apis: ["chat.completions", "messages", "responses", "gemini"],
        discount: 0.5,
      }),
      entry("deepseek/deepseek-v4.1-flash", { supported_apis: ["chat.completions", "responses"] }),
      entry("z-ai/glm-5.4", { supported_apis: ["chat.completions"] }),
      entry("google/gemini-3.8-flash", { supported_apis: ["gemini", "responses"] }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  const claude = models["anthropic/claude-opus-5.5"];
  assert.equal(claude.api.npm, "@ai-sdk/anthropic");
  assert.deepEqual(claude.also, ["@ai-sdk/openai", "@ai-sdk/google", "@ai-sdk/openai-compatible"]);
  assert.equal(claude.rate, 0.5);
  assert.equal(claude.rateWas, 1);
  assert.deepEqual(claude.serviceTiers, undefined);
  const deepseek = models["deepseek/deepseek-v4.1-flash"];
  assert.equal(deepseek.api.npm, "@ai-sdk/openai");
  assert.deepEqual(deepseek.also, ["@ai-sdk/openai-compatible"]);
  assert.equal(deepseek.rate, undefined);
  assert.deepEqual(deepseek.serviceTiers, ["auto", "standard_only"]);
  assert.deepEqual(models["z-ai/glm-5.4"].also, undefined);
  assert.deepEqual(models["z-ai/glm-5.4"].serviceTiers, ["auto", "standard_only"]);
  const gemini = models["google/gemini-3.8-flash"];
  assert.equal(gemini.api.npm, "@ai-sdk/google");
  assert.deepEqual(gemini.also, ["@ai-sdk/openai"]);
  assert.equal(gemini.serviceTiers, undefined);
});

test("a model searches on a protocol listed under also", () => {
  const models = buildModels(
    [
      entry("google/gemini-3.8-flash", {
        web_search: true,
        supported_apis: ["gemini", "responses", "chat.completions"],
      }),
      entry("z-ai/glm-5.4", { web_search: true, supported_apis: ["chat.completions"] }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  assert.equal(models["google/gemini-3.8-flash"].searchTool, true);
  assert.equal(models["z-ai/glm-5.4"].searchTool, undefined);
});

test("metadata fills variants, tool calling, attachment and interleaving", () => {
  const models = buildModels(
    [
      entry("deepseek/deepseek-v4.1-flash", {
        inputs: ["text", "image"],
        reasoning: true,
      }),
    ],
    {
      urls: URLS,
      providerID: PROVIDER,
      metadata: {
        "deepseek/deepseek-v4.1-flash": {
          id: "deepseek/deepseek-v4.1-flash",
          reasoning: true,
          tool_call: true,
          temperature: true,
          interleaved: { field: "reasoning_content" },
          reasoning_options: [
            { type: "toggle" },
            { type: "effort", values: ["low", "high", "max", "bad value"] },
          ],
        },
      },
    },
  );
  const model = models["deepseek/deepseek-v4.1-flash"];
  assert.equal(model.capabilities.reasoning, true);
  assert.equal(model.capabilities.toolcall, true);
  assert.equal(model.capabilities.attachment, true);
  assert.equal(model.capabilities.input.image, true);
  assert.equal(model.capabilities.input.pdf, false);
  assert.equal(model.capabilities.output.text, true);
  assert.deepEqual(model.capabilities.interleaved, { field: "reasoning_content" });
  assert.deepEqual(model.variants, { low: {}, high: {}, max: {} });
  assert.equal(model.capabilities.temperature, true);
});

test("non-text kinds map to image, video and decision models", () => {
  const image = entry("google/imagen-4", { outputs: ["image"], supported_apis: ["imagen"] });
  const video = entry("google/veo-3", { outputs: ["video"], supported_apis: ["veo"] });
  const decision = entry("cloudflare/clef-2", { outputs: ["decisions"], supported_apis: ["systemone"] });
  const mixed = entry("openai/gpt-6-luna", {
    outputs: ["text", "decisions"],
    supported_apis: ["systemone", "responses"],
  });
  assert.equal(imageProtocol(image), "imagen");
  assert.equal(imageProtocol(entry("x/y", { outputs: ["image"], supported_apis: [] })), undefined);
  assert.deepEqual(videoAPIs(video), ["veo"]);
  assert.equal(isVideoModel(video), true);
  assert.equal(isVideoModel(entry("x/y", { outputs: ["video"], supported_apis: [] })), false);
  assert.equal(decisionApi(decision), "systemone");
  assert.equal(decisionApi(entry("x/y", { outputs: ["decisions"], supported_apis: [] })), "systemone");
  assert.equal(decisionApi(entry("x/y", { outputs: ["decisions"], supported_apis: ["chat.completions"] })), undefined);

  const models = buildModels([image, video, decision, mixed, entry("x/speech", { outputs: ["speech"] })], {
    urls: URLS,
    metadata: {},
    providerID: PROVIDER,
  });
  assert.equal(models["google/imagen-4"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["google/veo-3"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["cloudflare/clef-2"].decides, true);
  assert.equal(models["cloudflare/clef-2"].capabilities.toolcall, false);
  assert.equal(models["openai/gpt-6-luna"].decides, undefined);
  assert.equal(models["x/speech"].api.npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(models["x/speech"].capabilities.output, {
    text: false,
    image: false,
    audio: true,
    video: false,
    pdf: false,
  });
  assert.equal(Object.keys(models).length, 5);
});

test("decision models are listed after the conversation ones", () => {
  const entries = [
    entry("cloudflare/clef-2", { outputs: ["decisions"], supported_apis: ["systemone"] }),
    entry("a/chat-1"),
    entry("google/imagen-4", { outputs: ["image"], supported_apis: ["imagen"] }),
    entry("typesafe/jev-1.16", { outputs: ["decisions"], supported_apis: ["systemone"] }),
    entry("b/chat-2"),
  ];
  const models = buildModels(entries, { urls: URLS, metadata: {}, providerID: PROVIDER });
  assert.deepEqual(Object.keys(models), [
    "a/chat-1",
    "b/chat-2",
    "google/imagen-4",
    "cloudflare/clef-2",
    "typesafe/jev-1.16",
  ]);
});

test("Bytedance audio generation models are exposed as speech", () => {
  const models = buildModels(
    [
      entry("bytedance/doubao-seed-audio-1.5", {
        outputs: ["audio", "video"],
        inputs: ["text", "image", "audio", "video"],
        supported_apis: ["audio.generations"],
      }),
    ],
    { urls: URLS, metadata: {}, providerID: PROVIDER },
  );
  const model = models["bytedance/doubao-seed-audio-1.5"];
  assert.equal(model.api.npm, "@ai-sdk/openai-compatible");
  assert.equal(model.capabilities.output.audio, true);
  assert.equal(model.capabilities.output.video, false);
  assert.equal(model.capabilities.toolcall, false);
});

test("speech, embedding, rerank and transcription models map to the OpenAI base", () => {
  const entries = [
    entry("openai/text-embedding-3-small", { outputs: ["embeddings"], supported_apis: ["embeddings"] }),
    entry("qwen/qwen3-rerank", { outputs: ["rerank"], supported_apis: ["rerank"] }),
    entry("vendor/bge-m3", { outputs: ["embeddings"], supported_apis: ["embeddings"] }),
    entry("qwen/qwen-audio-3.1-tts-flash", {
      outputs: ["speech"],
      inputs: ["text"],
      supported_apis: ["audio.speech"],
    }),
    entry("openai/gpt-transcribe", {
      outputs: ["transcription"],
      inputs: ["audio"],
      supported_apis: ["audio.transcriptions"],
    }),
    entry("xiaomi/mimo-v2.5-asr", {
      outputs: ["transcription"],
      inputs: ["audio"],
      supported_apis: ["audio.transcriptions"],
    }),
    entry("qwen/qwen-audio-3.1-asr-flash", {
      outputs: ["transcription"],
      inputs: ["audio"],
      supported_apis: ["audio.transcriptions"],
    }),
    entry("meta/muse-voice-transcribe-1.0", {
      outputs: ["text"],
      inputs: ["audio"],
      supported_apis: ["audio.transcriptions"],
    }),
    entry("qwen/qwen3-asr-flash", {
      outputs: ["text"],
      inputs: ["audio"],
      supported_apis: ["chat.completions", "audio.transcriptions"],
    }),
  ];
  const models = buildModels(entries, { urls: URLS, metadata: {}, providerID: PROVIDER });
  const emptyOutput = { text: false, image: false, audio: false, video: false, pdf: false };
  assert.deepEqual(Object.keys(models).sort(), [
    "meta/muse-voice-transcribe-1.0",
    "openai/gpt-transcribe",
    "openai/text-embedding-3-small",
    "qwen/qwen-audio-3.1-asr-flash-transcribe",
    "qwen/qwen-audio-3.1-tts-flash",
    "qwen/qwen3-asr-flash",
    "qwen/qwen3-asr-flash-transcribe",
    "qwen/qwen3-rerank",
    "vendor/bge-m3",
    "xiaomi/mimo-v2.5-asr",
  ]);
  const embedding = models["openai/text-embedding-3-small"];
  assert.deepEqual(embedding.api, {
    id: "openai/text-embedding-3-small",
    npm: "@ai-sdk/openai-compatible",
    url: URLS.openai,
  });
  assert.deepEqual(embedding.capabilities.output, emptyOutput);
  assert.deepEqual(models["qwen/qwen3-rerank"].capabilities.output, emptyOutput);
  // Magpie lists and groups these by what the plugin says first (#10417), so
  // an id that shows nothing (vendor/bge-m3) still lands under its kind.
  assert.equal(embedding.serves, "embedding");
  assert.equal(models["qwen/qwen3-rerank"].serves, "rerank");
  assert.equal(models["vendor/bge-m3"].serves, "embedding");
  assert.equal(models["qwen/qwen-audio-3.1-tts-flash"].serves, undefined);
  const speech = models["qwen/qwen-audio-3.1-tts-flash"];
  assert.deepEqual(speech.capabilities.output, {
    text: false,
    image: false,
    audio: true,
    video: false,
    pdf: false,
  });
  assert.deepEqual(models["openai/gpt-transcribe"].capabilities.output, emptyOutput);
  assert.deepEqual(models["xiaomi/mimo-v2.5-asr"].capabilities.output, emptyOutput);
  const alias = models["qwen/qwen-audio-3.1-asr-flash-transcribe"];
  assert.equal(alias.api.id, "qwen/qwen-audio-3.1-asr-flash");
  assert.deepEqual(alias.capabilities.output, emptyOutput);
  const meta = models["meta/muse-voice-transcribe-1.0"];
  assert.equal(meta.api.id, "meta/muse-voice-transcribe-1.0");
  assert.deepEqual(meta.capabilities.output, emptyOutput);
  const chat = models["qwen/qwen3-asr-flash"];
  assert.equal(chat.capabilities.output.text, true);
  const chatAlias = models["qwen/qwen3-asr-flash-transcribe"];
  assert.equal(chatAlias.api.id, "qwen/qwen3-asr-flash");
  assert.deepEqual(chatAlias.capabilities.output, emptyOutput);
});

test("allowedModels filters by tier, includes limited models, and falls back to the paid intersection", () => {
  const plans = [
    { planKey: "starter", models: [{ model_slug: "a/a" }] },
    { planKey: "pro", models: [{ model_slug: "a/a" }, { model_slug: "b/b" }], timeLimitedModels: [{ model_slug: "c/c" }] },
    { planKey: "max", models: [{ model_slug: "a/a" }, { model_slug: "b/b" }] },
    { planKey: "ultra", models: [{ model_slug: "a/a" }, { model_slug: "b/b" }, { model_slug: "d/d" }] },
  ];
  assert.deepEqual([...allowedModels(plans, "pro", true)].sort(), ["a/a", "b/b", "c/c"]);
  assert.deepEqual([...allowedModels(plans, "free", true)], []);
  assert.deepEqual([...allowedModels(plans, undefined, false)].sort(), ["a/a"]);
  assert.deepEqual([...allowedModels(plans, "unknown", true)].sort(), ["a/a"]);
  assert.equal(allowedModels([{ planKey: "starter", models: [] }], "starter", false), null);
  assert.throws(() => allowedModels([{ planKey: "pro" }], "pro", true), /entitlements are unavailable/);
});

test("buildModels applies the plan filter", () => {
  const entries = [entry("a/a"), entry("b/b"), entry("c/c")];
  const base = { urls: URLS, metadata: {}, providerID: PROVIDER };
  assert.deepEqual(
    Object.keys(buildModels(entries, { ...base, allowed: new Set(["a/a", "c/c"]) })).sort(),
    ["a/a", "c/c"],
  );
});
