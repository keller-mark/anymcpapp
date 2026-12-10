// Vitessce as a plain anywidget front-end module (AFM). A simplified version of the ESM in
// vitessce-python's widget.py: no plugins, page mode or local data server, and no import maps
// (MCP App hosts may block blob: imports and late import maps).
//
// Like vitessce-python's `_zarr_get` / `_zarr_get_range` commands, Zarr stores the view's CSP
// blocks are read through the server: `experimental.invoke("anymcpapp_fetch", ...)`, answered by
// the Python class's command or the npx server's fetch proxy (`--proxy`). Requests are batched,
// since on serverless platforms each call is one function invocation with a subrequest budget.
// esm.sh rewrites Vitessce's bare imports (react, react-dom, three, ...) to its own URLs, and
// ?deps pins React so that Vitessce and this module share one copy.
const REACT = "https://esm.sh/react@19.2.6";
const REACT_DOM_CLIENT = "https://esm.sh/react-dom@19.2.6/client?deps=react@19.2.6";
const VITESSCE = "https://esm.sh/vitessce@4.2.1?deps=react@19.2.6,react-dom@19.2.6";

// How long the view waits after the last change inside Vitessce (pan, zoom, selection, ...)
// before it saves the config, so dragging doesn't send a sync per frame.
const SAVE_DEBOUNCE_MS = 800;

// Fetch proxy (see js/src/server/proxy.ts): requests per call, calls in flight, how long requests
// wait to be batched, and the per-call timeout.
const FETCH_COMMAND = "anymcpapp_fetch";
const PROXY_BATCH = 32;
const PROXY_CONCURRENCY = 4;
const PROXY_BATCH_DELAY_MS = 5;
const PROXY_TIMEOUT_MS = 120_000;

let modules;
function loadModules() {
  modules ??= Promise.all([import(REACT), import(REACT_DOM_CLIENT), import(VITESSCE)]);
  return modules;
}

/** `https://*.example.com`-style CSP host-source matching, for an https URL. */
function allowedUrl(url, domains) {
  const m = /^https:\/\/([^/:?#]+)(?::443)?(?:[/?#]|$)/.exec(url);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return domains.some((d) => {
    if (!d.startsWith("https://")) return false;
    const pattern = d.slice("https://".length);
    return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
  });
}

/** String values of `url` / `*Url` keys anywhere inside `value`. */
function dataUrls(value, out = []) {
  if (Array.isArray(value)) {
    for (const v of value) dataUrls(v, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && /url$/i.test(k)) out.push(v);
      else dataUrls(v, out);
    }
  }
  return out;
}

/** Files Vitessce reads as Zarr stores (so they can be read through the server). */
function isZarrStore(file) {
  const type = typeof file?.fileType === "string" ? file.fileType : "";
  return type.includes("zarr") && !type.endsWith(".zip");
}

function files(config) {
  return (config?.datasets ?? []).flatMap((d) => (Array.isArray(d?.files) ? d.files : []));
}

/** Zarr store URLs the CSP blocks (read through the server), and other URLs that won't load. */
function classifyUrls(config, domains) {
  const proxied = [
    ...new Set(
      files(config)
        .filter((f) => isZarrStore(f) && typeof f.url === "string" && f.url.startsWith("https://") && !allowedUrl(f.url, domains))
        .map((f) => f.url),
    ),
  ];
  const blocked = dataUrls(config?.datasets ?? []).filter((u) => !proxied.includes(u) && !allowedUrl(u, domains));
  return { proxied, blocked };
}

/**
 * `fetch({ url, offset?, length?, suffixLength? })` through the server's FETCH_COMMAND: resolves
 * to the bytes, `undefined` for a missing key (4xx), or rejects. Requests made close together go
 * in one call; ones over the call's budget (`retry`) are queued again.
 */
function createProxyFetch(experimental, onError) {
  const pending = [];
  let inFlight = 0;
  let timer = 0;

  const schedule = (delay = PROXY_BATCH_DELAY_MS) => {
    if (!timer && pending.length && inFlight < PROXY_CONCURRENCY) timer = setTimeout(flush, delay);
  };

  async function flush() {
    timer = 0;
    const batch = pending.splice(0, PROXY_BATCH);
    if (!batch.length) return;
    inFlight++;
    schedule(0);
    try {
      const [response, buffers] = await experimental.invoke(
        FETCH_COMMAND,
        { requests: batch.map((p) => p.request) },
        { signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) },
      );
      batch.forEach((p, i) => {
        const r = response?.results?.[i] ?? { status: 0, error: "no result" };
        const b = buffers?.[i];
        if (r.retry) pending.push(p);
        else if (r.status >= 200 && r.status < 300) p.resolve(b ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(0));
        else if (r.status >= 400 && r.status < 500 && r.status !== 413) p.resolve(undefined); // missing key (S3 says 403)
        else p.reject(new Error(`${p.request.url}: ${r.error ?? `HTTP ${r.status}`}`));
      });
    } catch (err) {
      onError(err);
      for (const p of batch) p.reject(err);
    } finally {
      inFlight--;
      schedule();
    }
  }

  return (request) =>
    new Promise((resolve, reject) => {
      pending.push({ request, resolve, reject });
      schedule();
    });
}

/** zarrita-style stores (`get(key)`, `getRange(key, range)`) that read `url` + key through the server. */
function createProxyStores(urls, proxyFetch) {
  return Object.fromEntries(
    urls.map((url) => {
      const base = url.replace(/\/+$/, "");
      const keyUrl = (key) => `${base}${String(key).startsWith("/") ? "" : "/"}${key}`;
      return [
        url,
        {
          get: (key) => proxyFetch({ url: keyUrl(key) }),
          getRange: (key, range) => proxyFetch({ url: keyUrl(key), ...range }),
        },
      ];
    }),
  );
}

function resolveTheme(theme) {
  if (theme === "light" || theme === "dark") return theme;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

async function render({ model, el, experimental }) {
  el.classList.add("amx-vitessce");
  const notice = document.createElement("div");
  notice.className = "amx-notice";
  notice.hidden = true;
  const container = document.createElement("div");
  container.className = "amx-container";
  container.textContent = "Loading Vitessce…";
  el.append(notice, container);

  let proxyError = null;
  const showWarnings = () => {
    const { proxied, blocked } = classifyUrls(model.get("config") || {}, model.get("_data_domains") || []);
    const lines = [];
    if (blocked.length) {
      lines.push(
        `These data URLs are not on an allowed origin and will fail to load (use absolute https URLs on vitessce.io, AWS S3, Google Cloud Storage or Cloudflare R2; Zarr stores may be on any public https host): ${blocked.join(", ")}`,
      );
    }
    if (proxied.length && proxyError) {
      lines.push(
        `Couldn't read these Zarr stores through the server: ${proxied.join(", ")}. ${proxyError}`,
      );
    }
    notice.hidden = lines.length === 0;
    notice.textContent = lines.join("\n");
  };
  const proxyFetch = createProxyFetch(experimental, (err) => {
    const message = String(err?.message ?? err).replace(/^\[anymcpapp\]\s*/, "");
    if (proxyError === message) return;
    proxyError = message;
    showWarnings();
  });
  const setHeight = () => (container.style.height = `${model.get("height") || 600}px`);
  setHeight();
  showWarnings();

  let React, createRoot, Vitessce;
  try {
    const [react, reactDomClient, vitessce] = await loadModules();
    React = react.default ?? react;
    createRoot = reactDomClient.createRoot;
    Vitessce = vitessce.Vitessce;
  } catch (err) {
    container.textContent = `Failed to load Vitessce: ${err?.message ?? err}`;
    return;
  }
  container.textContent = "";
  const e = React.createElement;

  // Vitessce shadow-DOM support (e.g. marimo renders anywidgets in a shadow root).
  const rootNode = el.getRootNode();
  const styleContainer = rootNode === document ? undefined : rootNode;

  function VitessceWidget() {
    // `config` is what Vitessce was mounted with. It changes only when the config is set from
    // outside (the model calling the tool again, or set_state), and then `key` remounts Vitessce.
    // Changes made inside Vitessce are saved to the model, but not fed back in.
    const [{ config, key }, setMounted] = React.useState(() => ({ config: model.get("config"), key: 0 }));
    const [height, setHeightState] = React.useState(() => model.get("height") || 600);
    const [theme, setTheme] = React.useState(() => resolveTheme(model.get("theme")));
    const lastSaved = React.useRef(null);
    // One set of stores per mounted config (Vitessce keys them by file URL).
    const stores = React.useMemo(
      () => createProxyStores(classifyUrls(config, model.get("_data_domains") || []).proxied, proxyFetch),
      [config],
    );

    React.useEffect(() => {
      const onConfig = () => {
        const next = model.get("config");
        // Our own save, echoed back (by reference, or as a copy from a Python server).
        if (next === lastSaved.current?.config || JSON.stringify(next) === lastSaved.current?.json) return;
        setMounted((prev) => ({ config: next, key: prev.key + 1 }));
      };
      const onHeight = () => setHeightState(model.get("height") || 600);
      const onTheme = () => setTheme(resolveTheme(model.get("theme")));
      model.on("change:config", onConfig);
      model.on("change:height", onHeight);
      model.on("change:theme", onTheme);
      return () => {
        model.off("change:config", onConfig);
        model.off("change:height", onHeight);
        model.off("change:theme", onTheme);
      };
    }, []);

    const timer = React.useRef(0);
    React.useEffect(() => () => clearTimeout(timer.current), []);
    const onConfigChange = React.useCallback((next) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        lastSaved.current = { config: next, json: JSON.stringify(next) };
        model.set("config", next);
        model.save_changes();
      }, SAVE_DEBOUNCE_MS);
    }, []);

    if (!config || !Array.isArray(config.layout)) {
      return e("div", { className: "amx-empty" }, "No Vitessce config to show.");
    }
    return e(
      React.Suspense,
      { fallback: e("div", { className: "amx-empty" }, "Loading…") },
      e(Vitessce, { key, config, stores, height, theme, onConfigChange, validateConfig: true, styleContainer }),
    );
  }

  const root = createRoot(container);
  root.render(e(VitessceWidget));
  const onHeight = () => setHeight();
  model.on("change:config", showWarnings);
  model.on("change:height", onHeight);
  return () => {
    model.off("change:config", showWarnings);
    model.off("change:height", onHeight);
    root.unmount();
  };
}

export default { render };
