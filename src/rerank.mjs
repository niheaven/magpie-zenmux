// Magpie sends /v1/rerank in the shape Cohere, Jina and Voyage share (query
// and documents at the top level), while ZenMux takes DashScope's shape
// (input.query, input.documents and parameters). ZenMux's answer already
// carries results[].index and relevance_score, which those clients read.

import { isRecord } from "./validation.mjs";

/** The ZenMux body for a Cohere-shaped rerank request, or undefined to keep it. */
export function rerankBody(body) {
  if (!isRecord(body) || body.input !== undefined || !Array.isArray(body.documents)) return undefined;
  const documents = body.documents.map((doc) =>
    isRecord(doc) && typeof doc.text === "string" ? doc.text : doc,
  );
  const parameters = {};
  if (isRecord(body.parameters)) Object.assign(parameters, body.parameters);
  if (body.top_n !== undefined && parameters.top_n === undefined) parameters.top_n = body.top_n;
  if (body.return_documents !== undefined && parameters.return_documents === undefined) {
    parameters.return_documents = body.return_documents;
  }
  return {
    model: body.model,
    input: { query: typeof body.query === "string" ? body.query : "", documents },
    ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
  };
}
