// Magpie only falls back to the next member of a routing group for a 400 or
// 422 whose body it recognises. ZenMux (often through an upstream provider)
// words a field refusal in ways Magpie does not know, for example a call_id
// that is too long, and the group then treats it as the request's own fault
// and stops. Such a refusal is rewritten as unknown_parameter, which Magpie
// knows how to fall back on; everything it already classifies arrives as is.

const SHAPE_WORDS =
  /failed to deserialize|unknown (?:item |content |input )?(?:type|variant|field|parameter)|unknown_parameter|unrecognized (?:request argument|field|parameter)|extra (?:inputs|fields) are not permitted|additional properties are not allowed|schema exceeds the maximum (?:nesting )?depth|schema[^"]{0,60}\bnesting depth\b|function_declarations\[\d+\]\.parameters\b/i;
const CONTEXT_WORDS =
  /context_length_exceeded|prompt is too long|input is too long|(?:exceeds?|exceeded|over|beyond)(?: the)?(?: model'?s?)?(?: maximum)? context|context (?:length|limit|window) (?:exceeded|is exceeded)|context (?:window )?(?:is )?full\b|maximum context length|too many (?:input |prompt )?tokens|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文|input token count.*exceeds the maximum|maximum prompt length is \d|reduce the length of the messages|maximum allowed input length|longer than the model'?s context length|available context size|greater than the context length|prompt token count of [\d,]+ exceeds the limit|context window exceeds limit|exceeded model token limit|configured context size|prompt too long|prompt exceeds max length|context_window_exceeded|exceeded (?:max |maximum )?context length|range of input length should be|token limit exceeded|input tokens? (?:count )?(?:exceeds?|exceeded) (?:the )?(?:max(?:imum)? )?limit|(?:内容|输入|文本|提示词?|prompt|问题|对话|消息)(?:内容|文本)?(?:长度)?\s*(?:太长|过长|超长)|字数(?:太多|过多)|(?:内容|输入|文本|提示词?|prompt|问题|对话|消息)[^，。,.;；!！]{0,12}超(?:过|出)[^，。,.;；!！]{0,12}(?:长度|token|令牌|字数)|(?:输入|提示词?|prompt)\s*的?\s*(?:长度|token|令牌|字数)[^，。,.;；!！]{0,8}超(?:过|出)/i;
const QUOTA_WORDS =
  /quota|insufficient|balance|credit|billing|out of budget|budget (?:exceeded|exhausted)|exceeded|rate.?limit|usage.?limit|limit.?reached|hit your .*limit|limit.{0,24}resets|too many requests|overloaded|余额|额度|欠费|限流|频率|频繁|速率|套餐|用量|上限/i;
const CREDIT_WORDS =
  /insufficient.?(?:balance|credit|fund)|balance|credit|billing|payment|arrear|overdue|suspended|余额|欠费|充值|账户.*(?:不足|停)/i;
const UNSERVED_WORDS =
  /model.{0,80}(?:not (?:supported|accessible|available|found|enabled|allowed)|unsupported|does ?n[o']t exist|unknown|invalid)|(?:no such|unknown|invalid|unsupported) model|model_not_found|has no provider supported|deployment[ _]?not[ _]?found|deployment.{0,60}does ?n[o']t exist|模型.{0,12}(?:不存在|不支持|无权|未开通)/i;
const REFUSED_WORDS = /unapproved channel|illegal api invocation/i;
const REGION_WORDS =
  /\buser location is not supported for the api use\b|unsupported_country_region_territory|country, region,? or territory not supported/i;
// ZenMux's own validation, before an upstream sees the request.
const PLATFORM_CHECK = /parameter\s+\S+\s+is required|model\s+\S+\s+is not valid|field required/i;
// An upstream's field, as OpenAI words it, often with the vendor request id.
const UPSTREAM_FIELD =
  /invalid\s+['"][^'"]+['"]|expected a string with maximum length|string too (?:long|large|big)|\(\s*request_id\s*:/i;

const MAGPIE_RETRIES = new Set([401, 402, 403, 404, 408, 413, 429]);

// ZenMux can report a billing or rate error inside a stream that opened with HTTP 200.
const CREDIT_ERROR_TYPES = new Set(["insufficient_credit", "reject_no_credit", "quote_exceeded"]);

function errorObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const candidate of [value.error, value.response?.error, value]) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return candidate;
  }
  return undefined;
}

function documentedStatus(value) {
  const error = errorObject(value);
  if (!error) return 0;
  const code = typeof error.code === "string" ? error.code.trim() : "";
  const type = typeof error.type === "string" ? error.type.trim() : "";
  if (code === "402" && CREDIT_ERROR_TYPES.has(type)) return 402;
  if (code === "429" && type === "rate_limit") return 429;
  return 0;
}

function asText(body) {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body && typeof body === "object") return JSON.stringify(body);
  return body == null ? "" : String(body);
}

function readMessage(text) {
  try {
    const value = JSON.parse(text);
    const error = value?.error;
    if (typeof error === "string" && error.trim()) return error;
    if (error && typeof error === "object" && typeof error.message === "string") return error.message;
    if (typeof value?.message === "string") return value.message;
  } catch {
    // Not JSON: the body itself is the message.
  }
  return text.trim();
}

// "too long" on a field is not the prompt overflowing. Left in, a thread past
// half the window is told to compact and the next member is never asked.
function soften(message) {
  return message
    .replace(/\btoo long\b/gi, "over the limit")
    .replace(/\btoo large\b/gi, "over the limit")
    .replace(/\btoo big\b/gi, "over the limit");
}

/**
 * A 400 or 422 answer rewritten so Magpie falls back on it, or null when the
 * answer should reach Magpie unchanged.
 */
export function providerError(status, body) {
  if (status !== 400 && status !== 422) return null;
  const text = asText(body);
  const message = readMessage(text);
  const hay = text + "\n" + message;
  if (
    SHAPE_WORDS.test(hay) ||
    CONTEXT_WORDS.test(hay) ||
    QUOTA_WORDS.test(hay) ||
    CREDIT_WORDS.test(hay) ||
    UNSERVED_WORDS.test(hay) ||
    REFUSED_WORDS.test(hay) ||
    REGION_WORDS.test(hay) ||
    PLATFORM_CHECK.test(hay)
  ) {
    return null;
  }
  const upstream = status === 422 && /provider_unprocessable_entity_error/i.test(hay);
  if (!upstream && !UPSTREAM_FIELD.test(hay)) return null;
  const said = soften(message).trim() || "the upstream provider rejected the request";
  return {
    status,
    body: JSON.stringify({
      error: { message: said, type: "invalid_request_error", code: "unknown_parameter" },
    }),
  };
}

function carry(response, text) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

function jsonResponse(next) {
  return new Response(next.body, {
    status: next.status,
    headers: { "content-type": "application/json" },
  });
}

// A stream that answered 200 before a documented error keeps its reply's
// headers (Retry-After among them) and the error body as JSON. A wait the
// event itself names beside the error is carried out as well.
function errorResponse(response, status, text, event) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  const error = errorObject(event);
  for (const holder of [event?.headers, error?.headers]) {
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue;
    for (const [name, value] of Object.entries(holder)) {
      if (!/^retry-after(?:-ms)?$/i.test(name)) continue;
      if (typeof value !== "string" && typeof value !== "number") continue;
      if (!headers.has(name) && /^[\x20-\x7e]+$/.test(String(value))) headers.set(name, String(value));
    }
  }
  return new Response(text, { status, headers });
}

function sseEvents(buffer, flush) {
  const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n\n");
  const rest = flush ? "" : (parts.pop() ?? "");
  const events = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const data = [];
    for (const line of part.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const index = line.indexOf(":");
      if (index < 0) continue;
      if (line.slice(0, index) !== "data") continue;
      let value = line.slice(index + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      data.push(value);
    }
    if (data.length) events.push(data.join("\n"));
  }
  return { events, rest };
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

// An event that already carried part of the reply means the stream can no
// longer be turned into a clean refusal the next member could answer.
function hasContent(json) {
  if (!json || typeof json !== "object") return false;
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      const delta = choice?.delta ?? choice?.message ?? {};
      if (
        textOf(delta.content) ||
        textOf(delta.reasoning_content) ||
        textOf(delta.reasoning) ||
        textOf(delta.refusal) ||
        textOf(choice?.text)
      ) {
        return true;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true;
    }
  }
  if (typeof json.delta === "string" && json.delta) return true;
  if (typeof json.type === "string" && /content_block_delta|output_text/.test(json.type)) return true;
  return false;
}

function isErrorEvent(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (json.choices) return false;
  if (json.error != null && json.error !== false) return true;
  if (json.type === "error") return true;
  return typeof json.message === "string" && (json.type != null || json.code != null);
}

function eventStatus(json) {
  const blob = typeof json === "string" ? json : JSON.stringify(json);
  if (/provider_unprocessable_entity_error/i.test(blob)) return 422;
  return 400;
}

function replay(response, chunks, reader) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const stream = new ReadableStream({
    async pull(controller) {
      if (chunks.length) {
        controller.enqueue(chunks.shift());
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}

// An event stream that failed before any reply becomes the JSON a 400 or 422
// would be. ": ZENMUX PROCESSING" is a keep-alive, not an event. Once a
// content delta has passed, the stream goes on unchanged.
async function rewriteStream(response) {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let tail = "";
  let errorEvent = null;
  const consider = (flush) => {
    const parsed = sseEvents(tail, flush);
    tail = parsed.rest;
    let sawContent = false;
    for (const data of parsed.events) {
      if (!data || data === "[DONE]") continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        if (providerError(400, data) || providerError(422, data)) errorEvent = data;
        else sawContent = true;
        continue;
      }
      if (hasContent(json)) sawContent = true;
      else if (isErrorEvent(json) || documentedStatus(json)) errorEvent = json;
    }
    return sawContent;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        chunks.push(value);
        tail += decoder.decode(value, { stream: true });
      }
      if (done) tail += decoder.decode();
      if (consider(done)) return replay(response, chunks, reader);
      if (errorEvent) {
        const status = documentedStatus(errorEvent);
        const text = typeof errorEvent === "string" ? errorEvent : JSON.stringify(errorEvent);
        if (status) {
          await reader.cancel().catch(() => {});
          return errorResponse(response, status, text, errorEvent);
        }
        const next = providerError(eventStatus(errorEvent), text);
        if (next) {
          await reader.cancel().catch(() => {});
          return jsonResponse(next);
        }
        return replay(response, chunks, reader);
      }
      if (done) break;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return replay(response, chunks, reader);
}

/** ZenMux's reply, with an unrecognised upstream refusal rewritten. */
export async function rewriteUpstream(response) {
  if (MAGPIE_RETRIES.has(response.status) || response.status >= 500) return response;
  if (/text\/event-stream/i.test(response.headers.get("content-type") ?? "")) {
    return rewriteStream(response);
  }
  if (response.status !== 400 && response.status !== 422) return response;
  const text = await response.text();
  const next = providerError(response.status, text);
  if (!next) return carry(response, text);
  return jsonResponse(next);
}
