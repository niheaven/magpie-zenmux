// Request routing for the paths Magpie sends to a ZenMux model: plain chat
// protocols pass through, Gemini paths are rewritten to ZenMux's Vertex-style
// publishers route, image models are translated, and video and System One
// requests are answered by the plugin itself.

import { answerDecision } from "./decisions.mjs";
import { createImageGeneration, createImagePrediction } from "./images.mjs";
import { decisionApi, imageProtocol } from "./models.mjs";
import { ClientError, UpstreamError, pollVideo, startVideo, videoContent } from "./videos.mjs";

export const GEMINI_PATH =
  /^\/api\/vertex-ai\/v1\/models\/([^/]+)\/([^/]+):(streamGenerateContent|generateContent)$/u;
export const VIDEOS_PATH = /^(?:\/api\/v1)?\/videos(?:\/(.+?))?(\/content)?$/u;
export const SYSTEM_ONE_PATH = /^(?:\/api\/v1)?\/systemone$/u;

const INFERENCE_PATHS = new Set([
  "/api/v1/chat/completions",
  "/api/v1/responses",
  "/api/anthropic/v1/messages",
  "/api/v1/embeddings",
  "/api/v1/rerank",
  "/api/v1/audio/speech",
  "/api/v1/audio/transcriptions",
  "/api/anthropic/v1/messages/count_tokens",
  "/api/v1/images/generations",
  "/api/v1/images/edits",
]);

// The plugin serves a model on its own protocol base, so a request relayed on
// one of its other protocols (Magpie's model `also`) arrives under that base
// with the asked protocol's path. Each ZenMux protocol has its own prefix.
const WRONG_BASE_PATH =
  /^(?:\/api\/v1|\/api\/anthropic\/v1|\/api\/vertex-ai\/v1)\/(messages(?:\/count_tokens)?|responses|chat\/completions)$/u;
const WRONG_BASE_GEMINI =
  /^(?:\/api\/v1|\/api\/anthropic\/v1|\/api\/vertex-ai\/v1)\/models\/([^/]+)\/([^/]+):(streamGenerateContent|generateContent)$/u;

export function canonicalInferencePath(pathname) {
  const gemini = WRONG_BASE_GEMINI.exec(pathname);
  if (gemini) return "/api/vertex-ai/v1/models/" + gemini[1] + "/" + gemini[2] + ":" + gemini[3];
  const simple = WRONG_BASE_PATH.exec(pathname);
  if (!simple) return pathname;
  if (simple[1] === "messages") return "/api/anthropic/v1/messages";
  if (simple[1] === "messages/count_tokens") return "/api/anthropic/v1/messages/count_tokens";
  if (simple[1] === "responses") return "/api/v1/responses";
  return "/api/v1/chat/completions";
}

export function validateInferenceUrl(input, urls) {
  let url;
  try {
    url = new URL(input instanceof Request ? input.url : input);
  } catch {
    throw new Error("Invalid ZenMux inference URL.");
  }
  if (url.origin !== urls.origin || url.username || url.password) {
    throw new Error("Refusing to send a ZenMux API key to an unexpected endpoint.");
  }
  const pathname = canonicalInferencePath(url.pathname);
  if (
    !(
      INFERENCE_PATHS.has(pathname) ||
      GEMINI_PATH.test(pathname) ||
      VIDEOS_PATH.test(pathname) ||
      SYSTEM_ONE_PATH.test(pathname)
    )
  ) {
    throw new Error("Refusing to send a ZenMux API key to an unexpected endpoint.");
  }
  const canonical = new URL(url);
  canonical.pathname = pathname;
  return canonical;
}

function videoRequest(url) {
  const match = VIDEOS_PATH.exec(url.pathname);
  if (!match) return undefined;
  let id = match[1];
  if (id !== undefined) {
    try {
      // Magpie may escape the id once more on the way back.
      for (let escaped = id; ; ) {
        const once = decodeURIComponent(escaped);
        if (once === escaped) break;
        escaped = once;
        id = once;
      }
    } catch {
      id = undefined;
    }
  }
  return { id, hasId: match[1] !== undefined, content: match[2] !== undefined };
}

function statusOfError(error) {
  const said = /^ZenMux answered (\d{3})/u.exec(error?.message ?? "");
  const status = said ? Number(said[1]) : 502;
  return status >= 400 && status <= 599 ? status : 502;
}

function jsonAnswer(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function answerSystemOne(send, entries, request, urls) {
  if (request.method !== "POST") {
    return jsonAnswer(405, { error: { message: "method not allowed" } });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonAnswer(400, { error: { message: "request body must be JSON" } });
  }
  const entry = entries.find((candidate) => candidate.id === body?.model);
  const api = entry ? decisionApi(entry) : undefined;
  if (!entry || api === undefined) {
    return jsonAnswer(400, {
      error: { message: String(body?.model) + " is not a decision model ZenMux serves" },
    });
  }
  try {
    const answered = await answerDecision(send, entry, body, urls, api);
    return new Response(answered.body, {
      status: answered.status,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
    return jsonAnswer(statusOfError(error), {
      error: { message: error?.message ?? String(error) },
    });
  }
}

async function answerOneVideo(send, entries, request, video, urls) {
  if (video.id === undefined) {
    if (request.method !== "POST") {
      return jsonAnswer(405, { error: { message: "method not allowed" } });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonAnswer(400, { error: { message: "request body must be JSON" } });
    }
    const model = typeof body?.model === "string" ? body.model : "";
    if (!entries) {
      return jsonAnswer(503, { error: { message: "ZenMux's model directory is unavailable" } });
    }
    const started = await startVideo(send, entries, { ...body, model }, request.signal, urls);
    return jsonAnswer(200, started);
  }
  if (video.content) {
    const content = await videoContent(send, urls, video.id, request.signal);
    if (content.bytes) {
      return new Response(content.bytes, { status: content.status, headers: content.headers });
    }
    return new Response(content.body, {
      status: content.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (request.method !== "GET") {
    return jsonAnswer(405, { error: { message: "method not allowed" } });
  }
  return jsonAnswer(200, await pollVideo(send, urls, video.id, request.signal));
}

export async function answerVideo(send, entries, request, url, urls) {
  const video = videoRequest(url);
  if (!video) return undefined;
  if (video.hasId && video.id === undefined) {
    return jsonAnswer(400, {
      error: { message: "this is not the id of a video this plugin is making" },
    });
  }
  try {
    return await answerOneVideo(send, entries, request, video, urls);
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
    if (error instanceof ClientError) {
      return jsonAnswer(400, { error: { message: error.message } });
    }
    if (error instanceof UpstreamError) {
      return new Response(error.body, {
        status: error.status,
        headers: {
          "content-type": "application/json",
          ...(error.retryAfter ? { "retry-after": error.retryAfter } : {}),
        },
      });
    }
    return jsonAnswer(statusOfError(error), {
      error: { message: error?.message ?? String(error) },
    });
  }
}

export async function routeGemini(request, url, urls, entries) {
  const match = GEMINI_PATH.exec(url.pathname);
  if (!match) return undefined;
  const [, provider, name, operation] = match;
  const entry = entries.find((candidate) => candidate.id === provider + "/" + name);
  const image = entry?.outputs?.includes("image") ?? false;
  const protocol = image ? imageProtocol(entry) : undefined;
  const stream = operation === "streamGenerateContent";
  let target = new URL(
    urls.vertex +
      "/publishers/" +
      provider +
      "/models/" +
      name +
      ":" +
      (protocol === "imagen" ? "predict" : operation),
  );
  if (stream && (!protocol || protocol === "gemini")) target.searchParams.set("alt", "sse");
  let next = request;
  if (image) {
    let body = await request.json();
    if (protocol === "imagen") {
      body = createImagePrediction(body);
    } else if (protocol === "images") {
      body = createImageGeneration(body, entry.id);
      target = new URL(urls.openai + "/images/" + (body.images ? "edits" : "generations"));
    } else {
      body.generationConfig ??= {};
      body.generationConfig.responseModalities ??= ["TEXT", "IMAGE"];
    }
    next = new Request(request, { body: JSON.stringify(body) });
  }
  return {
    request: new Request(target, next),
    imageProtocol: protocol,
    stream,
  };
}
