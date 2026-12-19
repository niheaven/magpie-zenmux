// Magpie asks an image model in Gemini's generateContent shape; ZenMux serves
// images as Gemini, Imagen or OpenAI Images depending on the model. These
// helpers translate one into the other and back.

import { isRecord } from "./validation.mjs";

function imageInput(body) {
  const parts = [
    ...(body.systemInstruction?.parts ?? []),
    ...(body.contents ?? []).flatMap((content) => content.parts ?? []),
  ].filter((part) => !part.thought);
  const prompt = parts
    .filter((part) => typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  if (!prompt.trim()) throw new Error("Image generation requires a text prompt");
  if (parts.some((part) => part.fileData)) {
    throw new Error("Image editing requires inline image data");
  }
  return {
    prompt,
    images: parts.filter((part) => part.inlineData).map((part) => part.inlineData),
    config: body.generationConfig ?? {},
  };
}

export function createImagePrediction(body) {
  const { prompt, images, config } = imageInput(body);
  const referenceImages = images.map((image, index) => ({
    referenceId: index + 1,
    referenceType: "REFERENCE_TYPE_RAW",
    referenceImage: {
      bytesBase64Encoded: image.data,
      mimeType: image.mimeType,
    },
  }));
  return {
    instances: [{ prompt, ...(referenceImages.length ? { referenceImages } : {}) }],
    ...(config.imageConfig?.imageSize ? { sampleImageSize: config.imageConfig.imageSize } : {}),
    parameters: {
      sampleCount: config.candidateCount ?? 1,
      ...(config.imageConfig?.aspectRatio ? { aspectRatio: config.imageConfig.aspectRatio } : {}),
      ...(config.seed !== undefined ? { seed: config.seed } : {}),
    },
  };
}

export function createImageGeneration(body, model) {
  const { prompt, images, config } = imageInput(body);
  return {
    model,
    prompt,
    n: config.candidateCount ?? 1,
    ...(!model.startsWith("openai/gpt-image-") ? { response_format: "b64_json" } : {}),
    ...(images.length
      ? {
          images: images.map((image) => ({
            image_url: "data:" + image.mimeType + ";base64," + image.data,
          })),
        }
      : {}),
  };
}

function imageMimeType(data, format) {
  if (format) return "image/" + format;
  if (data.startsWith("/9j/")) return "image/jpeg";
  if (data.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

const KNOWN_ASPECTS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "5:4", "4:5", "9:16", "16:9", "21:9"]);

function aspectRatioOf(size) {
  const match = /^(\d+)x(\d+)$/i.exec(String(size ?? "").trim());
  if (!match) return undefined;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (!(w > 0 && h > 0)) return undefined;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(w, h);
  const ratio = w / divisor + ":" + h / divisor;
  return KNOWN_ASPECTS.has(ratio) ? ratio : undefined;
}

function imagesFromForm(form) {
  const files = [...form.getAll("image"), ...form.getAll("image[]")];
  return Promise.all(
    files
      .filter((file) => file && typeof file === "object" && typeof file.arrayBuffer === "function")
      .map(async (file) => ({
        data: Buffer.from(await file.arrayBuffer()).toString("base64"),
        mimeType: typeof file.type === "string" && file.type ? file.type : "image/png",
      })),
  );
}

/**
 * The model and fields of an OpenAI Images request from Magpie (JSON
 * generations or multipart edits), or undefined when it names no model.
 */
export async function openAiImageInput(request) {
  if (request.method !== "POST") return undefined;
  const contentType = request.headers.get("content-type") ?? "";
  if (/multipart\/form-data/i.test(contentType)) {
    let form;
    try {
      form = await request.clone().formData();
    } catch {
      return undefined;
    }
    const model = form.get("model");
    if (typeof model !== "string" || model === "") return undefined;
    const count = Number(form.get("n") ?? 1);
    const size = form.get("size");
    return {
      model,
      prompt: typeof form.get("prompt") === "string" ? form.get("prompt") : "",
      n: Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
      size: typeof size === "string" && size !== "" ? size : undefined,
      images: await imagesFromForm(form),
    };
  }
  let body;
  try {
    body = await request.clone().json();
  } catch {
    return undefined;
  }
  if (!isRecord(body) || typeof body.model !== "string" || body.model === "") return undefined;
  const count = Number(body.n ?? 1);
  return {
    model: body.model,
    prompt: typeof body.prompt === "string" ? body.prompt : "",
    n: Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
    size: typeof body.size === "string" && body.size !== "" ? body.size : undefined,
    images: [],
  };
}

/** The Vertex request for an imagen or Gemini image model. */
export function imageRouteRequest(input, protocol, urls) {
  const slash = input.model.indexOf("/");
  if (slash <= 0 || slash === input.model.length - 1) return undefined;
  const provider = input.model.slice(0, slash);
  const name = input.model.slice(slash + 1);
  const ratio = aspectRatioOf(input.size);
  if (protocol === "imagen") {
    const referenceImages = input.images.map((image, index) => ({
      referenceId: index + 1,
      referenceType: "REFERENCE_TYPE_RAW",
      referenceImage: { bytesBase64Encoded: image.data, mimeType: image.mimeType },
    }));
    return {
      url: urls.vertex + "/publishers/" + provider + "/models/" + name + ":predict",
      body: {
        instances: [{ prompt: input.prompt, ...(referenceImages.length ? { referenceImages } : {}) }],
        parameters: { sampleCount: input.n, ...(ratio ? { aspectRatio: ratio } : {}) },
      },
    };
  }
  return {
    url: urls.vertex + "/publishers/" + provider + "/models/" + name + ":generateContent",
    body: {
      contents: [
        {
          role: "user",
          parts: [
            ...(input.prompt ? [{ text: input.prompt }] : []),
            ...input.images.map((image) => ({
              inlineData: { mimeType: image.mimeType, data: image.data },
            })),
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        candidateCount: input.n,
        ...(ratio ? { imageConfig: { aspectRatio: ratio } } : {}),
      },
    },
  };
}

/** A Vertex imagen or Gemini image answer as the OpenAI Images answer Magpie reads. */
export async function openAiImagesAnswer(response, protocol) {
  if (!response.ok) return response;
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return response;
  let payload;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    return Response.json({ error: { message: "ZenMux returned an unreadable image answer" } }, { status: 502 });
  }
  const images = [];
  if (protocol === "imagen") {
    for (const prediction of Array.isArray(payload?.predictions) ? payload.predictions : []) {
      if (typeof prediction?.bytesBase64Encoded !== "string" || prediction.bytesBase64Encoded === "") continue;
      images.push({
        b64_json: prediction.bytesBase64Encoded,
        ...(typeof prediction.mimeType === "string" && prediction.mimeType ? { media_type: prediction.mimeType } : {}),
      });
    }
  } else {
    for (const candidate of Array.isArray(payload?.candidates) ? payload.candidates : []) {
      for (const part of candidate?.content?.parts ?? []) {
        const inline = part?.inlineData;
        if (typeof inline?.data !== "string" || inline.data === "") continue;
        images.push({
          b64_json: inline.data,
          ...(typeof inline.mimeType === "string" && inline.mimeType ? { media_type: inline.mimeType } : {}),
        });
      }
    }
  }
  if (images.length === 0) {
    return Response.json({ error: { message: "ZenMux returned no images" } }, { status: 502 });
  }
  return Response.json({
    created: Math.floor(Date.now() / 1000),
    data: images,
    ...(isRecord(payload.usage) ? { usage: payload.usage } : {}),
  });
}

export async function imageGenerationResponse(response, stream, protocol) {
  if (!response.ok) return response;
  const result = await response.json();
  const images = protocol === "images" ? result.data : result.predictions;
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error("ZenMux returned no images");
  }
  const parts = images.map((image) => {
    const data = protocol === "images" ? image.b64_json : image.bytesBase64Encoded;
    if (!data) throw new Error(image.raiFilteredReason || "ZenMux returned no inline image data");
    const mimeType = image.mimeType ?? imageMimeType(data, result.output_format);
    return { inlineData: { data, mimeType } };
  });
  const payload = JSON.stringify({
    candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }],
    ...(result.usage
      ? {
          usageMetadata: {
            promptTokenCount: result.usage.input_tokens,
            candidatesTokenCount: result.usage.output_tokens,
            totalTokenCount: result.usage.total_tokens,
          },
        }
      : {}),
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", stream ? "text/event-stream" : "application/json");
  return new Response(stream ? "data: " + payload + "\n\n" : payload, {
    status: response.status,
    headers,
  });
}
