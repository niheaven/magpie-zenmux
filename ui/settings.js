// Settings → Plugins panel: edits the plugin-level options (plugins.json
// options) the same way the JSON editor does, through magpie.options.
(async () => {
  const theme = await magpie.ready;
  const lang = String(theme?.lang || navigator.language || "en").toLowerCase();
  if (lang.startsWith("zh")) {
    document.documentElement.lang = "zh-CN";
    for (const el of document.querySelectorAll("[data-zh]")) el.textContent = el.dataset.zh;
  }

  const $ = (id) => document.getElementById(id);
  const status = $("status");
  const form = $("form");
  const setStatus = (text, error = false) => {
    status.textContent = text;
    status.classList.toggle("error", error);
  };
  const listOf = (text) =>
    text
      .split(/[\s,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);

  function syncRouting() {
    const type = $("routingType").value;
    $("primaryFactorRow").hidden = type !== "priority";
    $("providersRow").hidden = type !== "order";
  }

  function fill(options) {
    $("origin").value = options.origin ?? "";
    $("modelsDevOrigin").value = options.modelsDevOrigin ?? "";
    $("passthrough").checked = options.passthrough === true;
    const routing = options.routing ?? {};
    $("routingType").value = routing.type ?? "";
    $("primaryFactor").value = routing.primary_factor ?? "";
    $("providers").value = Array.isArray(routing.providers) ? routing.providers.join(", ") : "";
    $("fallback").value =
      options.fallback === undefined || options.fallback === null ? "" : String(options.fallback);
    $("dailyWarmupTimes").value = Array.isArray(options.dailyWarmupTimes)
      ? options.dailyWarmupTimes.join(", ")
      : "";
    syncRouting();
  }

  function collect() {
    const next = {};
    const origin = $("origin").value.trim();
    if (origin) next.origin = origin;
    const modelsDevOrigin = $("modelsDevOrigin").value.trim();
    if (modelsDevOrigin) next.modelsDevOrigin = modelsDevOrigin;
    if ($("passthrough").checked) next.passthrough = true;

    const type = $("routingType").value;
    if (type) {
      const routing = { type };
      if (type === "priority") {
        const factor = $("primaryFactor").value.trim();
        if (factor) routing.primary_factor = factor;
      }
      if (type === "order") {
        const providers = listOf($("providers").value);
        if (providers.length === 0) throw new Error("Routing type order needs at least one provider.");
        routing.providers = providers;
      }
      next.routing = routing;
    }

    const fallback = $("fallback").value.trim();
    if (fallback) next.fallback = fallback;

    const times = listOf($("dailyWarmupTimes").value);
    for (const time of times) {
      if (!/^\d{1,2}:\d{2}$/u.test(time)) {
        throw new Error(`Warm-up time "${time}" must be HH:MM.`);
      }
    }
    if (times.length > 0) next.dailyWarmupTimes = times;
    return next;
  }

  $("routingType").addEventListener("change", syncRouting);

  $("reset").addEventListener("click", () => {
    fill({});
    setStatus("Defaults shown. Click Save to apply.");
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const saved = await magpie.options.set(collect());
      fill(saved);
      setStatus("Saved.");
    } catch (error) {
      setStatus(String(error?.message || error), true);
    }
  });

  try {
    fill(await magpie.options.get());
  } catch (error) {
    setStatus(String(error?.message || error), true);
  }
})();