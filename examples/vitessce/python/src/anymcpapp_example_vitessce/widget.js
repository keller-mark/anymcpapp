// Vitessce as a plain anywidget front-end module (AFM). A simplified version of the ESM in
// vitessce-python's widget.py: no plugins, page mode, local data server, or Python-backed zarr
// stores, and no import maps (MCP App hosts may block blob: imports and late import maps).
// esm.sh rewrites Vitessce's bare imports (react, react-dom, three, ...) to its own URLs, and
// ?deps pins React so that Vitessce and this module share one copy.
const REACT = "https://esm.sh/react@19.2.6";
const REACT_DOM_CLIENT = "https://esm.sh/react-dom@19.2.6/client?deps=react@19.2.6";
const VITESSCE = "https://esm.sh/vitessce@4.2.1?deps=react@19.2.6,react-dom@19.2.6";

// How long the view waits after the last change inside Vitessce (pan, zoom, selection, ...)
// before it saves the config, so dragging doesn't send a sync per frame.
const SAVE_DEBOUNCE_MS = 800;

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

function resolveTheme(theme) {
  if (theme === "light" || theme === "dark") return theme;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

async function render({ model, el }) {
  el.classList.add("amx-vitessce");
  const notice = document.createElement("div");
  notice.className = "amx-notice";
  notice.hidden = true;
  const container = document.createElement("div");
  container.className = "amx-container";
  container.textContent = "Loading Vitessce…";
  el.append(notice, container);

  const showWarnings = () => {
    const config = model.get("config") || {};
    const bad = dataUrls(config.datasets || []).filter((u) => !allowedUrl(u, model.get("_data_domains") || []));
    notice.hidden = bad.length === 0;
    notice.textContent = bad.length
      ? `These data URLs are not on an allowed origin and will fail to load (use absolute https URLs on vitessce.io, AWS S3, Google Cloud Storage or Cloudflare R2): ${bad.join(", ")}`
      : "";
  };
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
      e(Vitessce, { key, config, height, theme, onConfigChange, validateConfig: true, styleContainer }),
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
