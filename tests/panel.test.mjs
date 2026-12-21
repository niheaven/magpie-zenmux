import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

test("package.json declares a Settings > Plugins options panel with its files", () => {
  const pkg = JSON.parse(read("package.json"));
  const panels = pkg.magpie?.panels ?? [];
  const settings = panels.find((panel) => panel.slot === "settings");
  assert.ok(settings, "settings panel declared");
  assert.equal(settings.file, "ui/settings.html");
  assert.equal(settings.title, "ZenMux options");
  assert.equal(settings.titles?.zh, "ZenMux 选项");
  assert.ok(pkg.files.includes("ui"));
  for (const file of ["ui/settings.html", "ui/settings.css", "ui/settings.js"]) {
    assert.ok(existsSync(path.join(root, file)), file + " exists");
  }
});

test("settings panel uses the plugin bridge and only plugin-level option fields", () => {
  const html = read("ui/settings.html");
  assert.match(html, /src="_magpie\/bridge\.js"/);
  assert.match(html, /src="settings\.js"/);
  assert.match(html, /rel="stylesheet" href="settings\.css"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/u, "no inline scripts");
  for (const id of [
    "origin",
    "modelsDevOrigin",
    "passthrough",
    "routingType",
    "primaryFactor",
    "providers",
    "fallback",
    "dailyWarmupTimes",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /builderModels|paygModels|allowlist/iu, "model allowlists live in Magpie's provider editor");
  const js = read("ui/settings.js");
  assert.match(js, /magpie\.options\.get\(\)/);
  assert.match(js, /magpie\.options\.set\(/);
  assert.doesNotMatch(js, /\bfetch\s*\(/u);
});
