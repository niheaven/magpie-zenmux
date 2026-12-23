import assert from "node:assert/strict";
import { test } from "node:test";
import { builderUsage } from "../src/usage.mjs";

const quota = { used_flows: 57.2, max_flows: 800 };

test("Builder appends display-only details after both unchanged quota windows", () => {
  for (const extraUsage of [false, true]) {
    const original = builderUsage({ quota_5_hour: quota, quota_7_day: quota }, extraUsage);
    const result = builderUsage({
      quota_5_hour: { ...quota, remaining_flows: 742.8, used_value_usd: 1.879 },
      quota_7_day: { ...quota, remaining_flows: 0, used_value_usd: 0 },
    }, extraUsage);
    assert.deepEqual(result.windows, [
      ...original.windows,
      { name: "5h details", display: "742.8 Flows left · $1.88 equivalent used", aside: true },
      { name: "7d details", display: "0 Flows left · $0.00 equivalent used", aside: true },
    ]);
  }
});

test("Builder omits invalid details independently and skips empty rows", () => {
  const result = builderUsage({
    quota_5_hour: { ...quota, remaining_flows: 10, used_value_usd: -1 },
    quota_7_day: { ...quota, remaining_flows: null, used_value_usd: 0.125 },
  }, false);
  assert.deepEqual(result.windows.slice(2), [
    { name: "5h details", display: "10 Flows left", aside: true },
    { name: "7d details", display: "$0.125 equivalent used", aside: true },
  ]);
  const empty = builderUsage({
    quota_5_hour: quota,
    quota_7_day: { ...quota, remaining_flows: Infinity, used_value_usd: "invalid" },
  }, false);
  assert.equal(empty.windows.length, 2);
});

test("Builder details alone do not count as rolling quota data", () => {
  const result = builderUsage({ quota_7_day: { remaining_flows: 0 } }, false);
  assert.equal(result.error, "ZenMux did not return rolling quota data.");
  assert.deepEqual(result.windows, [{ name: "7d details", display: "0 Flows left", aside: true }]);
});
