// Shared capability probes. Inlined (as a classic script) into both probe.html (the MCP App
// view) and static/frame.html (the nested iframe served from the MCP server's own origin).
// Defines globalThis.runCoreTests(ctx) -> Promise<Result[]>.
//
// Result = { id, group, status: "pass" | "fail" | "skip", detail, violations: string[] }
(function () {
  "use strict";

  // Minimal wasm module: (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
  const WASM_ADD = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01,
    0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09,
    0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
  ]);

  const CDN = {
    esmsh: "https://esm.sh/tiny-invariant@1.3.3",
    jsdelivr: "https://cdn.jsdelivr.net/npm/tiny-invariant@1.3.3/+esm",
    unpkg: "https://unpkg.com/nanoid@5.0.9/non-secure/index.js",
    // Deliberately NOT declared in the resource's CSP metadata: should be blocked.
    undeclared: "https://ga.jspm.io/npm:tiny-invariant@1.3.3/dist/esm/tiny-invariant.js",
  };
  const UNDECLARED_FETCH = "https://api.github.com/zen";

  // The canonical AFM counter, as a string (what anywidget's `_esm = "..."` would hold).
  const COUNTER_ESM = `
function render({ model, el }) {
  const btn = document.createElement("button");
  const label = () => \`count is \${model.get("count")}\`;
  btn.textContent = label();
  btn.addEventListener("click", () => { model.set("count", model.get("count") + 1); model.save_changes(); });
  model.on("change:count", () => { btn.textContent = label(); });
  el.appendChild(btn);
  return () => btn.remove();
}
export default { render };
`;

  // ---------- helpers ----------

  const violations = [];
  document.addEventListener("securitypolicyviolation", (e) => {
    violations.push({
      t: performance.now(),
      directive: e.effectiveDirective || e.violatedDirective,
      blocked: e.blockedURI,
      policy: e.originalPolicy,
      disposition: e.disposition,
    });
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (p, ms, what) =>
    Promise.race([p, sleep(ms).then(() => { throw new Error(`timeout after ${ms}ms (${what})`); })]);

  const signals = (globalThis.__probeSignals = globalThis.__probeSignals || {});
  let uid = 0;
  const nextId = () => `s${Date.now().toString(36)}_${uid++}`;

  /** Inject an inline <script> and wait for it to call back via __probeSignals[id]. */
  function injectInline(code, { type = "module", timeout = 2000 } = {}) {
    const id = nextId();
    const done = new Promise((resolve, reject) => {
      signals[id] = { resolve, reject };
    });
    const s = document.createElement("script");
    if (type) s.type = type;
    s.textContent = code.replaceAll("__ID__", JSON.stringify(id));
    document.head.appendChild(s);
    return withTimeout(done, timeout, "inline script never ran");
  }

  /**
   * The strategy-A loader: rewrite `export default` so an inline module hands its exports back.
   * (Production would use es-module-lexer/js; a regex is enough to test the mechanism.)
   */
  function loadAfmInline(esm) {
    if (!/\bexport\s+default\b/.test(esm)) throw new Error("no default export");
    const rewritten =
      esm.replace(/\bexport\s+default\b/, "const __afm_default__ =") +
      `\n;globalThis.__probeSignals[__ID__].resolve({ default: __afm_default__ });\n`;
    return injectInline(rewritten, { type: "module", timeout: 3000 });
  }

  function fakeModel(state) {
    const target = new EventTarget();
    let saves = 0;
    return {
      get: (k) => state[k],
      set: (k, v) => { state[k] = v; target.dispatchEvent(new Event(`change:${k}`)); },
      on: (name, cb) => target.addEventListener(name, cb),
      off: (name, cb) => target.removeEventListener(name, cb),
      save_changes: () => { saves++; },
      send: () => {},
      get saves() { return saves; },
    };
  }

  /** Render an AFM module into a scratch element and click its button once. */
  async function exerciseAfm(mod) {
    const widget = typeof mod.default === "function" ? await mod.default() : mod.default;
    const model = fakeModel({ count: 1 });
    const el = document.createElement("div");
    el.style.display = "none";
    document.body.appendChild(el);
    const controller = new AbortController();
    const cleanup = await widget.render({ model, el, signal: controller.signal, experimental: {} });
    const btn = el.querySelector("button");
    if (!btn) throw new Error("render() produced no button");
    const before = btn.textContent;
    btn.click();
    const after = btn.textContent;
    if (typeof cleanup === "function") await cleanup();
    controller.abort();
    el.remove();
    if (after !== "count is 2" || model.saves !== 1) {
      throw new Error(`unexpected widget behaviour: "${before}" -> "${after}", saves=${model.saves}`);
    }
    return `rendered; "${before}" -> click -> "${after}"; save_changes called`;
  }

  function workerRoundTrip(worker, timeout = 3000) {
    return withTimeout(
      new Promise((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => reject(new Error(`worker error: ${e.message || "load failed"}`));
      }).finally(() => worker.terminate()),
      timeout,
      "worker never replied",
    ).then((v) => {
      if (v !== 42) throw new Error(`worker replied ${v}`);
      return "worker replied 21*2=42";
    });
  }
  const startWorker = (w) => { w.postMessage(21); return w; };

  // ---------- test table ----------

  function buildTests({ server }) {
    const S = (p) => `${server}${p}`;
    return [
      // -- environment (informational) --
      ["env", "origin", async () => `origin=${location.origin} protocol=${location.protocol} secure=${isSecureContext}`],
      ["env", "crossOriginIsolated / SharedArrayBuffer", async () => {
        if (!crossOriginIsolated) throw new Error(`crossOriginIsolated=false, SharedArrayBuffer=${typeof SharedArrayBuffer}`);
        return "isolated";
      }],
      ["env", "localStorage", async () => { localStorage.setItem("__p", "1"); localStorage.removeItem("__p"); return "ok"; }],
      ["env", "indexedDB", async () => withTimeout(new Promise((res, rej) => {
        const r = indexedDB.open("__probe"); r.onsuccess = () => { r.result.close(); res("ok"); }; r.onerror = () => rej(r.error);
      }), 2000, "indexedDB")],
      ["env", "WebGL2", async () => {
        const gl = document.createElement("canvas").getContext("webgl2");
        if (!gl) throw new Error("no webgl2 context");
        return gl.getParameter(gl.VERSION);
      }],
      ["env", "OffscreenCanvas", async () => { new OffscreenCanvas(1, 1).getContext("2d"); return "ok"; }],

      // -- code evaluation --
      ["eval", "eval()", async () => { if (eval("1+1") !== 2) throw new Error("bad"); return "ok"; }],
      ["eval", "new Function()", async () => { if (new Function("return 2")() !== 2) throw new Error("bad"); return "ok"; }],

      // -- inline script injection (the strategy-A mechanism) --
      ["inline", "inject classic inline <script>", async () => {
        await injectInline("globalThis.__probeSignals[__ID__].resolve(1);", { type: "" }); return "ran";
      }],
      ["inline", "inject inline <script type=module>", async () => {
        await injectInline("globalThis.__probeSignals[__ID__].resolve(1);"); return "ran";
      }],
      ["inline", "inject inline <style>", async () => {
        const st = document.createElement("style"); st.textContent = ".__probe_css{width:7px}"; document.head.appendChild(st);
        const d = document.createElement("div"); d.className = "__probe_css"; document.body.appendChild(d);
        const w = getComputedStyle(d).width; d.remove(); st.remove();
        if (w !== "7px") throw new Error(`style not applied (width=${w})`); return "applied";
      }],
      ["inline", "constructable stylesheet (adoptedStyleSheets)", async () => {
        const sheet = new CSSStyleSheet(); sheet.replaceSync(".x{color:red}"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; return "ok";
      }],

      // -- strategy A: ESM string at runtime --
      ["A: ESM string", "import(blob: URL)  [anywidget's current loader]", async () => {
        const url = URL.createObjectURL(new Blob(["export const v = 1;"], { type: "text/javascript" }));
        try { const m = await withTimeout(import(url), 3000, "blob import"); if (m.v !== 1) throw new Error("bad"); return "ok"; }
        finally { URL.revokeObjectURL(url); }
      }],
      ["A: ESM string", "import(data: URL)", async () => {
        const m = await withTimeout(import("data:text/javascript,export%20const%20v%3D1"), 3000, "data import");
        if (m.v !== 1) throw new Error("bad"); return "ok";
      }],
      ["A: ESM string", "AFM counter via inline-module + export-default rewrite", async () => exerciseAfm(await loadAfmInline(COUNTER_ESM))],
      ["A: ESM string", "AFM via inline module that imports from a declared CDN (esm.sh)", async () => {
        const esm = `import invariant from "${CDN.esmsh}";\n` + COUNTER_ESM.replace("function render", "invariant(true);\nfunction render");
        return exerciseAfm(await loadAfmInline(esm));
      }],
      ["A: ESM string", "inline <script type=importmap> + bare specifier", async () => {
        const im = document.createElement("script");
        im.type = "importmap";
        im.textContent = JSON.stringify({ imports: { "probe-bare-spec": CDN.esmsh } });
        document.head.appendChild(im);
        await injectInline(`import inv from "probe-bare-spec"; globalThis.__probeSignals[__ID__].resolve(typeof inv);`, { timeout: 4000 });
        return "bare specifier resolved via importmap (added after other modules loaded)";
      }],

      // -- strategy B: ESM by URL --
      ["B: ESM URL", "import() from declared CDN esm.sh", async () => { await withTimeout(import(CDN.esmsh), 6000, "esm.sh"); return "ok"; }],
      ["B: ESM URL", "import() from declared CDN cdn.jsdelivr.net", async () => { await withTimeout(import(CDN.jsdelivr), 6000, "jsdelivr"); return "ok"; }],
      ["B: ESM URL", "import() from declared CDN unpkg.com", async () => { await withTimeout(import(CDN.unpkg), 6000, "unpkg"); return "ok"; }],
      ["B: ESM URL", "import() from UNDECLARED CDN ga.jspm.io (expect fail)", async () => { await withTimeout(import(CDN.undeclared), 6000, "jspm"); return "LOADED - CSP did not block an undeclared origin"; }],
      ["B: ESM URL", "import() from MCP server origin (incl. relative import)", async () => {
        const m = await withTimeout(import(S("/static/mod.js")), 5000, "server mod.js");
        if (m.value !== 42 || m.relValue !== "relative-ok") throw new Error("bad exports"); return "ok, relative import resolved";
      }],
      ["B: ESM URL", "AFM counter imported by URL from MCP server origin", async () => exerciseAfm(await withTimeout(import(S("/static/counter.js")), 5000, "counter.js"))],

      // -- network --
      ["network", "fetch() MCP server origin (connectDomains)", async () => {
        const r = await withTimeout(fetch(S("/static/rel.js")), 5000, "fetch"); return `HTTP ${r.status}`;
      }],
      ["network", "fetch() UNDECLARED origin (expect fail)", async () => {
        const r = await withTimeout(fetch(UNDECLARED_FETCH), 5000, "fetch"); return `LOADED (HTTP ${r.status}) - CSP did not block`;
      }],

      // -- WebAssembly --
      ["wasm", "new WebAssembly.Module(bytes) (sync compile, inline bytes)", async () => {
        const inst = new WebAssembly.Instance(new WebAssembly.Module(WASM_ADD)); return `add(2,3)=${inst.exports.add(2, 3)}`;
      }],
      ["wasm", "WebAssembly.instantiate(bytes) (async, inline bytes)", async () => {
        const { instance } = await WebAssembly.instantiate(WASM_ADD); return `add(2,3)=${instance.exports.add(2, 3)}`;
      }],
      ["wasm", "WebAssembly.instantiateStreaming(fetch(server/add.wasm))", async () => {
        const { instance } = await withTimeout(WebAssembly.instantiateStreaming(fetch(S("/static/add.wasm"))), 5000, "wasm stream");
        return `add(2,3)=${instance.exports.add(2, 3)}`;
      }],

      // -- workers --
      ["workers", "new Worker(blob: URL)", async () => workerRoundTrip(startWorker(new Worker(URL.createObjectURL(
        new Blob(["onmessage=e=>postMessage(e.data*2)"], { type: "text/javascript" }))))) ],
      ["workers", "new Worker(blob: URL, {type:module})", async () => workerRoundTrip(startWorker(new Worker(URL.createObjectURL(
        new Blob(["onmessage=e=>postMessage(e.data*2)"], { type: "text/javascript" })), { type: "module" })))],
      ["workers", "new Worker(data: URL)", async () => workerRoundTrip(startWorker(new Worker(
        "data:text/javascript,onmessage=e=>postMessage(e.data*2)")))],
      ["workers", "new Worker(MCP server URL) (cross-origin)", async () => workerRoundTrip(startWorker(new Worker(S("/static/worker.js"))))],
      ["workers", "new Worker(blob: importScripts(MCP server URL))", async () => workerRoundTrip(startWorker(new Worker(URL.createObjectURL(
        new Blob([`importScripts(${JSON.stringify(S("/static/worker.js"))})`], { type: "text/javascript" })))))],
    ];
  }

  globalThis.runCoreTests = async function runCoreTests(ctx, { only } = {}) {
    const results = [];
    for (const [group, id, fn] of buildTests(ctx)) {
      if (only && !only.includes(group)) continue;
      const start = performance.now();
      let status, detail;
      try {
        detail = String(await fn());
        status = "pass";
      } catch (e) {
        status = "fail";
        detail = String((e && e.message) || e);
      }
      await sleep(30); // securitypolicyviolation events are dispatched asynchronously
      const v = violations.filter((x) => x.t >= start).map((x) => `${x.directive} ${x.blocked}`);
      // Tests that are *expected* to be blocked pass when they fail.
      if (/expect fail/.test(id)) status = status === "fail" ? "pass" : "fail";
      results.push({ group, id, status, detail, violations: [...new Set(v)] });
      ctx.onResult && ctx.onResult(results[results.length - 1]);
    }
    return results;
  };

  globalThis.getObservedPolicies = () => [...new Set(violations.map((v) => v.policy))];
})();
