import assert from "node:assert/strict";

export const wrap = (data) => ({ success: true, data });

export const plan = (planKey, ids, limited = []) => ({
  planKey,
  models: ids.map((model_slug) => ({ model_slug })),
  timeLimitedModels: limited.map((model_slug) => ({ model_slug })),
});

/**
 * Replaces global fetch with routes keyed by pathname. Every request must have
 * a route; tests that need to assert the origin or headers read them off calls.
 */
export function network(t, routes) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input);
    const headers = new Headers(options.headers ?? request?.headers);
    const redirect = options.redirect ?? request?.redirect;
    calls.push({ url, headers, options, request, redirect });
    assert.ok(
      Object.hasOwn(routes, url.pathname),
      "unexpected request: " + url.origin + url.pathname,
    );
    const value = routes[url.pathname];
    return typeof value === "function"
      ? value({ url, headers, options, request, redirect })
      : Response.json(value);
  });
  return calls;
}

export function catalogRoutes({ models = [], vertexModels = [], details = [], plans = null, modelsDev = {} } = {}) {
  const routes = {
    "/api/v1/models": { data: models },
    "/api/vertex-ai/v1beta/models": { models: vertexModels },
    "/api/frontend/model/available/list": wrap(details),
    "/api.json": { zenmux: { models: modelsDev } },
  };
  if (plans) routes["/api/subscription/public/get_all_plans"] = wrap(plans);
  return routes;
}

export const chatEntry = (id, extra = {}) => ({
  id,
  display_name: id,
  input_modalities: ["text"],
  output_modalities: ["text"],
  context_length: 128_000,
  max_tokens: 32_000,
  capabilities: { reasoning: false },
  publish_time: "2026-01-01",
  ...extra,
});
