// ZenMux's speech and transcription APIs are not OpenAI's wiring: speech
// answers JSON carrying base64 audio, and transcription takes a JSON body
// ({model, input_audio: {data|url, format?}}) instead of OpenAI's multipart
// form. Magpie relays a plugin's audio routes OpenAI-shaped, so these helpers
// convert in both directions.

import { isRecord } from "./validation.mjs";

const FORMATS = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/webm": "webm",
};

function audioFormat(type, name) {
  const mime = String(type ?? "").split(";")[0].trim().toLowerCase();
  if (FORMATS[mime]) return FORMATS[mime];
  const match = /\.([a-z0-9]+)$/i.exec(String(name ?? ""));
  return match ? match[1].toLowerCase() : undefined;
}

function carried(response, text) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/** The ZenMux JSON body for an OpenAI multipart transcription request. */
export async function transcriptionBody(form, model) {
  const file = form.get("file");
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") return undefined;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const format = audioFormat(file.type, file.name);
  const body = {
    model,
    input_audio: { data: Buffer.from(bytes).toString("base64"), ...(format ? { format } : {}) },
  };
  const language = form.get("language") ?? form.get("languages[]") ?? form.get("languages");
  if (typeof language === "string" && language.trim() !== "") body.language = language.trim();
  return body;
}

/** ZenMux's JSON {text, model, usage} as OpenAI's transcription answer. */
export async function transcriptionAnswer(response, format) {
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return response;
  const text = await response.text();
  if (response.status < 200 || response.status >= 300) return carried(response, text);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return carried(response, text);
  }
  if (!isRecord(body) || typeof body.text !== "string") return carried(response, text);
  if (format === "text") {
    return new Response(body.text, {
      status: response.status,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return carried(response, text);
}

const GENERATION_FORMATS = {
  mp3: "mp3",
  wav: "wav",
  pcm: "pcm",
  opus: "ogg_opus",
  ogg: "ogg_opus",
  ogg_opus: "ogg_opus",
};

const GENERATION_MIME = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  pcm: "audio/pcm",
  ogg_opus: "audio/ogg",
};

/** An OpenAI speech request as ZenMux's Bytedance audio generation body. */
export function speechGeneration(body) {
  if (!isRecord(body) || typeof body.model !== "string" || typeof body.input !== "string") {
    return undefined;
  }
  if (body.input === "") return undefined;
  const format = GENERATION_FORMATS[String(body.response_format ?? "").toLowerCase()] ?? "wav";
  return {
    format,
    body: {
      model: body.model,
      content: [{ type: "text", text: body.input }],
      output_format: format,
    },
  };
}

/** ZenMux's synchronous audio generation JSON as the audio bytes OpenAI sends. */
export async function speechGenerationAnswer(response, format) {
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return response;
  const text = await response.text();
  if (response.status < 200 || response.status >= 300) return carried(response, text);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return carried(response, text);
  }
  const audios = body?.content?.audios;
  const url = Array.isArray(audios)
    ? audios.map((audio) => audio?.url).find((value) => typeof value === "string" && /^https?:\/\//i.test(value))
    : undefined;
  if (!url) return carried(response, text);
  let media;
  try {
    media = await fetch(url);
  } catch (error) {
    return Response.json(
      { error: { message: "ZenMux audio file could not be downloaded: " + (error?.message ?? String(error)) } },
      { status: 502 },
    );
  }
  if (!media.ok) {
    return Response.json(
      { error: { message: "ZenMux audio file download failed with " + media.status } },
      { status: 502 },
    );
  }
  const output = typeof body.output_format === "string" ? body.output_format : format;
  const headers = new Headers();
  headers.set("content-type", GENERATION_MIME[output] ?? "audio/wav");
  return new Response(new Uint8Array(await media.arrayBuffer()), { status: 200, headers });
}

/** ZenMux's JSON {audio, mime_type} speech answer as the audio bytes OpenAI sends. */
export async function speechAnswer(response) {
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return response;
  const text = await response.text();
  if (response.status < 200 || response.status >= 300) return carried(response, text);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return carried(response, text);
  }
  if (!isRecord(body) || typeof body.audio !== "string") return carried(response, text);
  const headers = new Headers();
  headers.set("content-type", typeof body.mime_type === "string" && body.mime_type ? body.mime_type : "audio/mpeg");
  return new Response(Buffer.from(body.audio, "base64"), { status: response.status, headers });
}
