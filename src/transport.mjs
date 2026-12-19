import { speechAnswer, speechGeneration, speechGenerationAnswer, transcriptionAnswer, transcriptionBody } from "./audio.mjs";
import { inferenceKey } from "./authentication.mjs";
import { rewriteUpstream } from "./errors.mjs";
import { rerankBody } from "./rerank.mjs";
import { imageGenerationResponse, imageRouteRequest, openAiImageInput, openAiImagesAnswer } from "./images.mjs";
import { imageProtocol } from "./models.mjs";
import {
  GEMINI_PATH,
  SYSTEM_ONE_PATH,
  VIDEOS_PATH,
  answerSystemOne,
  answerVideo,
  routeGemini,
  validateInferenceUrl,
} from "./routing.mjs";
import { isRecord } from "./validation.mjs";

const PRIVATE_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
];

/**
 * Sends one request with the account's inference key and nothing else that
 * could carry a credential. The key only ever goes to the configured origin:
 * every caller validates the URL first, and redirects are refused.
 */
function keyedSend(key) {
  return async (input, init = {}) => {
    const source = input instanceof Request ? input : undefined;
    const url = new URL(source ? source.url : input instanceof URL ? input.href : String(input));
    const headers = new Headers(init.headers ?? source?.headers);
    for (const name of PRIVATE_HEADERS) headers.delete(name);
    if (url.pathname.startsWith("/api/anthropic/")) {
      headers.set("x-api-key", key);
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    } else {
      headers.set("authorization", "Bearer " + key);
    }
    const method = (init.method ?? source?.method ?? "GET").toUpperCase();
    const body =
      init.body !== undefined
        ? init.body
        : source && method !== "GET" && method !== "HEAD"
          ? source.body
          : undefined;
    const signal = init.signal ?? source?.signal;
    const requestInit = { method, headers, redirect: "error" };
    if (body !== undefined && body !== null) {
      requestInit.body = body;
      if (typeof body === "object" && typeof body.getReader === "function") {
        requestInit.duplex = "half";
      }
    }
    if (signal) requestInit.signal = signal;
    return fetch(new Request(url, requestInit));
  };
}

const ROUTING_PATHS = new Set(["/api/v1/chat/completions", "/api/v1/responses"]);
const RERANK_PATH = "/api/v1/rerank";
const IMAGE_PATHS = new Set(["/api/v1/images/generations", "/api/v1/images/edits"]);
const SPEECH_PATH = "/api/v1/audio/speech";
const TRANSCRIPTIONS_PATH = "/api/v1/audio/transcriptions";
const TRANSCRIPTION_ALIAS = "-transcribe";

function rebuilt(request, body, headers = request.headers) {
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
    signal: request.signal,
  });
}

// Magpie's /v1/rerank body is Cohere-shaped; ZenMux wants DashScope's input
// object. A body that already carries input goes through untouched.
async function withRerankBody(request) {
  if (request.method !== "POST") return request;
  const raw = await request.text();
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return rebuilt(request, raw);
  }
  const translated = rerankBody(body);
  return rebuilt(request, translated ? JSON.stringify(translated) : raw);
}

// Models whose ZenMux id Magpie cannot recognise as transcription are listed
// under a local "<slug>-transcribe" alias; the vendor id is sent upstream.
function apiModel(model, entries) {
  if (!model.endsWith(TRANSCRIPTION_ALIAS)) return model;
  const base = model.slice(0, -TRANSCRIPTION_ALIAS.length);
  if (Array.isArray(entries)) {
    if (entries.some((entry) => entry.id === model)) return model;
    return entries.some((entry) => entry.id === base) ? base : model;
  }
  const bare = base.slice(base.lastIndexOf("/") + 1).toLowerCase();
  return /-asr-|^mimo-|-stt-|-voice-|doubao-seed/.test(bare) ? base : model;
}

// Bytedance audio generation models (audio.generations) are served as Magpie
// speech models; their OpenAI speech request becomes ZenMux's synchronously
// answered audio generation body, and its returned audio URL becomes bytes.
async function prepareSpeechGeneration(request, entries, urls) {
  if (request.method !== "POST") return undefined;
  let body;
  try {
    body = await request.clone().json();
  } catch {
    return undefined;
  }
  if (!isRecord(body) || typeof body.model !== "string" || !Array.isArray(entries)) return undefined;
  const entry = entries.find((candidate) => candidate?.id === body.model);
  if (!entry || !(entry.supported_apis ?? []).includes("audio.generations")) return undefined;
  const generation = speechGeneration(body);
  if (!generation) return undefined;
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  return {
    request: new Request(new URL(urls.openai + "/audio/generations"), {
      method: "POST",
      headers,
      body: JSON.stringify(generation.body),
      signal: request.signal,
    }),
    format: generation.format,
  };
}

async function prepareTranscription(request, entries) {
  let form;
  try {
    form = await request.clone().formData();
  } catch {
    return { request };
  }
  const model = String(form.get("model") ?? "");
  const body = await transcriptionBody(form, apiModel(model, entries));
  if (!body) return { request };
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  const format = String(form.get("response_format") ?? "").trim().toLowerCase();
  return { request: rebuilt(request, JSON.stringify(body), headers), format };
}

// ZenMux accepts provider preferences (routing and a fallback model) in the
// JSON body of Chat Completions and Responses requests. Existing body values
// win over the plugin defaults.
async function withProviderPreferences(request, preferences) {
  if (!preferences || request.method !== "POST") return request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return request;
  }
  if (!ROUTING_PATHS.has(url.pathname)) return request;
  const raw = await request.text();
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Request(url, {
      method: request.method,
      headers: request.headers,
      body: raw,
      signal: request.signal,
    });
  }
  if (!isRecord(body)) {
    return new Request(url, {
      method: request.method,
      headers: request.headers,
      body: raw,
      signal: request.signal,
    });
  }
  body.provider = { ...preferences, ...(isRecord(body.provider) ? body.provider : {}) };
  return new Request(url, {
    method: request.method,
    headers: request.headers,
    body: JSON.stringify(body),
    signal: request.signal,
  });
}

async function markExpiredSignIn(response) {
  if (response.status !== 403) return response;
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return response;
  let error;
  try {
    error = JSON.parse(await response.clone().text())?.error;
  } catch {
    return response;
  }
  if (
    !isRecord(error) ||
    (error.type !== "access_denied" &&
      error.code !== "access_denied" &&
      !/invalid or missing api key/i.test(String(error.message ?? "")))
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("x-magpie-sign-in", "expired");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createTransport({ urls, plan, getAuth, catalog, preferences }) {
  async function entries() {
    const cached = catalog.peek();
    if (cached) return cached;
    return catalog.directory();
  }

  return {
    async fetch(input, init) {
      const url = validateInferenceUrl(input, urls);
      const request =
        input instanceof Request
          ? input.url === url.href
            ? input
            : new Request(url, input)
          : new Request(url, init);
      const key = inferenceKey(await getAuth());
      const send = keyedSend(key);

      if (SYSTEM_ONE_PATH.test(url.pathname)) {
        return answerSystemOne(send, await entries(), request, urls);
      }
      if (VIDEOS_PATH.test(url.pathname)) {
        let list;
        try {
          list = await entries();
        } catch {
          list = undefined;
        }
        return answerVideo(send, list, request, url, urls);
      }
      let outgoing = request;
      let route;
      let transcribeFormat;
      let speechGenerationFormat;
      let imageRoute;
      if (GEMINI_PATH.test(url.pathname)) {
        route = await routeGemini(request, url, urls, await entries());
        outgoing = route.request;
      } else if (url.pathname === SPEECH_PATH) {
        let list;
        try {
          list = await entries();
        } catch {
          list = undefined;
        }
        const prepared = await prepareSpeechGeneration(request, list, urls);
        if (prepared) {
          outgoing = prepared.request;
          speechGenerationFormat = prepared.format;
        }
      } else if (url.pathname === TRANSCRIPTIONS_PATH) {
        let list;
        try {
          list = await entries();
        } catch {
          list = undefined;
        }
        const prepared = await prepareTranscription(request, list);
        outgoing = prepared.request;
        transcribeFormat = prepared.format;
      } else if (IMAGE_PATHS.has(url.pathname)) {
        let list;
        try {
          list = await entries();
        } catch {
          list = undefined;
        }
        const input = await openAiImageInput(request);
        const entry = input && Array.isArray(list) ? list.find((candidate) => candidate?.id === input.model) : undefined;
        const protocol = entry ? imageProtocol(entry) : undefined;
        if (protocol === "imagen" || protocol === "gemini") {
          const target = imageRouteRequest(input, protocol, urls);
          if (target) {
            const headers = new Headers(request.headers);
            headers.delete("content-length");
            headers.set("content-type", "application/json");
            outgoing = new Request(new URL(target.url), {
              method: "POST",
              headers,
              body: JSON.stringify(target.body),
              signal: request.signal,
            });
            imageRoute = protocol;
          }
        }
      } else if (url.pathname === RERANK_PATH) {
        outgoing = await withRerankBody(request);
      } else {
        outgoing = await withProviderPreferences(request, preferences);
      }
      const response = await send(outgoing);
      const shaped =
        route && (route.imageProtocol === "images" || route.imageProtocol === "imagen")
          ? await imageGenerationResponse(response, route.stream, route.imageProtocol)
          : response;
      let result = await rewriteUpstream(shaped);
      if (imageRoute) result = await openAiImagesAnswer(result, imageRoute);
      if (url.pathname === SPEECH_PATH) {
        result = speechGenerationFormat
          ? await speechGenerationAnswer(result, speechGenerationFormat)
          : await speechAnswer(result);
      }
      if (url.pathname === TRANSCRIPTIONS_PATH) {
        result = await transcriptionAnswer(result, transcribeFormat);
      }
      return markExpiredSignIn(result);
    },
  };
}

export async function createLoader(deps) {
  inferenceKey(await deps.getAuth());
  const transport = createTransport(deps);
  return { fetch: (input, init) => transport.fetch(input, init) };
}
