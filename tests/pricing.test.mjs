import assert from "node:assert/strict";
import { test } from "node:test";
import { feePrice, modelCost } from "../src/pricing.mjs";

test("the cheapest of several upstream rows is the effective price", () => {
  const entry = {
    pricings: {
      prompt: [
        { value: 0.075, unit: "perMTokens", currency: "USD" },
        { value: 0.15, unit: "perMTokens", currency: "USD" },
      ],
      completion: [{ value: 0.3, unit: "perMTokens", currency: "USD" }],
      input_cache_read: [
        { value: 0.0015, unit: "perMTokens", currency: "USD" },
        { value: 0.003, unit: "perMTokens", currency: "USD" },
      ],
    },
    discount: 1,
  };
  assert.deepEqual(modelCost(entry), {
    input: 0.075,
    output: 0.3,
    cache: { read: 0.0015, write: 0 },
  });
});

test("long-context tiers do not flatten into the base rate", () => {
  const entry = {
    pricings: {
      prompt: [
        { value: 16, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gt: "272" } } },
        { value: 8, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gte: "0" } } },
      ],
      completion: [
        { value: 60, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gt: "272" } } },
        { value: 40, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gte: "0" } } },
      ],
      input_cache_read: [
        { value: 0.8, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gt: "272" } } },
        { value: 0.4, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gte: "0" } } },
      ],
      input_cache_write: [
        { value: 20, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gt: "272" } } },
        { value: 10, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { unit: "kTokens", gte: "0" } } },
      ],
    },
    discount: 1,
  };
  assert.deepEqual(modelCost(entry), {
    input: 8,
    output: 40,
    cache: { read: 0.4, write: 10 },
  });
});

test("rows without a base condition fall back to the cheapest row", () => {
  const entry = {
    pricings: {
      prompt: [
        { value: 2, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { gt: "128" } } },
        { value: 1, unit: "perMTokens", currency: "USD", conditions: { prompt_tokens: { gt: "64" } } },
      ],
      completion: [{ value: 3, unit: "perMTokens", currency: "USD" }],
    },
    discount: 1,
  };
  assert.equal(feePrice(entry, "prompt"), 1);
});

test("non-token units and other currencies are ignored", () => {
  const entry = {
    pricings: {
      prompt: [
        { value: 30, unit: "perMillionCharacters", currency: "USD" },
        { value: 1, unit: "perMTokens", currency: "CNY" },
      ],
      completion: [{ value: 4, unit: "perMTokens", currency: "USD" }],
    },
    discount: 1,
  };
  assert.equal(feePrice(entry, "prompt"), undefined);
  assert.equal(modelCost(entry), undefined);
});

test("flat frontend prices apply the discount and cache-write preference", () => {
  const entry = {
    flat_prices: { prompt: "1.0", completion: 2, cache_read: "0.1", cache_write: "1.25" },
    discount: 0.5,
    pricings: undefined,
  };
  assert.deepEqual(modelCost(entry), {
    input: 0.5,
    output: 1,
    cache: { read: 0.05, write: 0.625 },
  });
  const shorter = {
    flat_prices: { prompt: 1, completion: 2 },
    discount: 1,
    pricings: { input_cache_write_5_min: [{ value: 0.8, unit: "perMTokens", currency: "USD" }] },
  };
  assert.equal(feePrice(shorter, "input_cache_write"), undefined);
  assert.equal(modelCost(shorter).cache.write, 0.8);
});

test("a model without input and output prices has no cost", () => {
  assert.equal(modelCost({ pricings: { prompt: [{ value: 1, unit: "perMTokens", currency: "USD" }] }, discount: 1 }), undefined);
});
