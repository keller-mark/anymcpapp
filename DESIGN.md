# anymcpapp: running AFM (anywidget) modules as MCP Apps

Goal: any ES module that follows the [Anywidget Front-end Module (AFM)](references/anywidget/paper/paper.md)
spec (`export default { initialize, render }`) should be usable as an MCP App with little or no extra work.

Sources: `references/ext-apps/specification/draft/apps.mdx`, `references/ext-apps/docs/csp-cors.md`,
`references/ext-apps/examples/{basic-host,qr-server}`, `references/anywidget/packages/{types,anywidget}`,
`references/anyhtmlwidget/inst/htmlwidgets/anyhtmlwidget.js`.

---

## 1. Constraints that decide everything

### 1.1 The CSP the spec tells hosts to use

The spec (`apps.mdx` §"Host Behavior" and §"CSP Construction from Metadata") gives this CSP:

```
default-src 'none';
script-src  'self' 'unsafe-inline' <resourceDomains>;
style-src   'self' 'unsafe-inline' <resourceDomains>;
connect-src 'self' <connectDomains>;
img-src     'self' data: <resourceDomains>;
font-src    'self' <resourceDomains>;
media-src   'self' data: <resourceDomains>;
frame-src   <frameDomains> | 'none';
base-uri    <baseUriDomains> | 'self';
object-src  'none';
```

Hosts "MAY further restrict but MUST NOT allow undeclared domains". The reference `basic-host`
(`examples/basic-host/serve.ts:78`) is much looser: it allows `'unsafe-eval' blob: data:`. **Don't
treat basic-host as representative.** Design for the spec CSP.

What that means for running a widget:

| Technique | Under the spec CSP | Why |
|---|---|---|
| `import(URL.createObjectURL(new Blob([esm])))` (what anywidget and anyhtmlwidget do today) | ❌ blocked | `blob:` isn't in `script-src` |
| `import("data:text/javascript,…")` | ❌ blocked | `data:` isn't in `script-src` |
| `eval` / `new Function` | ❌ blocked | no `'unsafe-eval'`. The ext-apps SDK itself turns on zod `jitless` for this reason (`src/app.ts:167`) |
| **Adding an inline `<script type="module">` with `textContent = esm`** | ✅ allowed | `'unsafe-inline'` applies to inline scripts added through the DOM too. This is also the mechanism `vite-plugin-singlefile` output depends on. Breaks only if a host adds a nonce, hash, or `'strict-dynamic'`. |
| `import("https://cdn.example/widget.js")` | ✅ if the origin is in `resourceDomains` | The response also needs CORS headers (module scripts are fetched in CORS mode) |
| `fetch()` to an API or data | ✅ if the origin is in `connectDomains` | |
| **WebAssembly compile/instantiate** | ⚠️ **blocked** unless the host adds `'wasm-unsafe-eval'` | Delivery method doesn't matter: singlefile-inlined base64 is blocked just like CDN-hosted wasm |
| **Web Workers** | ⚠️ effectively blocked | `worker-src` falls back to `script-src`. Cross-origin worker URLs are disallowed by browsers, and the `blob:` workaround is blocked by CSP. |

**The WASM and Worker rows matter more than how the ESM gets delivered.** Vitessce depends on both
(zarr/numcodecs codecs, decoding in workers), and so do many widgets in the scientific Python
ecosystem. Under the spec CSP, no strategy here (runtime or build-time) makes WASM or workers work.
Only the host's CSP does. **Before committing to any design, measure each target host empirically**
(see §5, step 0).

### 1.2 Why the docs push `vite-plugin-singlefile`

The UI is an MCP *resource* (HTML text) that the host writes into a sandboxed iframe on an origin
the host controls, using a `blob:` navigation, `document.write`, or a per-server hash domain like
`<sha>.claudemcpcontent.com`. There's no same-origin server, so relative `<script src="./assets/x.js">`
references can't resolve. Singlefile fixes this by inlining everything. It's a convenience, not a
requirement: the docs (`examples/basic-server-*/README.md`) name `_meta.ui.csp.resourceDomains` as the
alternative. The official Python example (`examples/qr-server/server.py`) already skips the build:
it loads the SDK from `https://unpkg.com` and declares `resourceDomains: ["https://unpkg.com"]`.

**How to avoid huge HTML files:** ship a small loader HTML and serve the heavy JS/WASM from an
origin you know ahead of time. The simplest such origin is **the MCP server itself**: it already has a
public URL, can serve `/static/*` with `Access-Control-Allow-Origin: *`, and that URL goes in
`resourceDomains` (scripts) and `connectDomains` (wasm/data fetches). The HTML resource stays small,
and the host can cache it (§"Host MAY prefetch and cache UI resource content"). Large assets get
ordinary HTTP caching. Inlining wasm as base64 adds ~33% to its size and doesn't avoid
`'wasm-unsafe-eval'` anyway.

### 1.3 Other protocol facts that affect the design

- `_meta.ui.resourceUri` and `_meta.ui.csp` are **static per tool/resource** and may be prefetched or
  cached. **Per-widget code therefore can't go in the HTML resource of a generic app.** It has to arrive
  at runtime, through tool input/result data or an app-initiated request.
- `structuredContent` and `_meta` on tool results are **not added to model context**. They're the right
  channel for state, and even for ESM text, without filling the LLM's context.
- Tools with `_meta.ui.visibility: ["app"]` are hidden from the model and callable only by the view.
  These are the backend for `model.save_changes()`, `model.send()`, and `experimental.invoke()`.
- The view can call `app.callServerTool`, `app.readServerResource`, `app.updateModelContext`,
  `app.sendMessage`, and `app.downloadFile`. The server can't push to a view at arbitrary times.
  Server→view updates arrive only as tool input/results (`ontoolinput`, `ontoolresult`) or as replies
  to the view's own calls.

---

## 2. Mapping AFM onto the MCP Apps bridge

The AFM host contract is small (`references/anywidget/packages/types/index.ts`):
`render({ model, el, signal, experimental })`, `initialize({ model, signal, experimental })`, and an
`AnyModel` with `get/set/on/off/save_changes/send`. anyhtmlwidget already shows how to implement
`AnyModel` for a non-Jupyter backend (`anyhtmlwidget.js`, ~100 lines). An MCP version:

| AFM | MCP Apps implementation |
|---|---|
| initial `model` state | tool arguments (`ontoolinput`) merged with tool result `structuredContent.state` (`ontoolresult`) |
| `model.get/set/on/off` | local state plus an `EventTarget`, as in anyhtmlwidget |
| `model.save_changes()` | `app.callServerTool("anymcpapp_save_changes", {widget_id, instance_id, patch})` (app-only tool). Optionally also `app.updateModelContext(...)` so the LLM sees the current widget state. This has no equivalent in Jupyter and is a strong selling point. |
| `model.send(msg)` / `on("msg:custom")` | app-only tool `anymcpapp_custom_msg`; the reply's content is emitted as `msg:custom` |
| `experimental.invoke(name, msg)` | `app.callServerTool(name, msg)`, nearly a 1:1 match |
| server → view state change (e.g. the LLM calls the tool again) | `ontoolresult` with new `structuredContent.state` → `model.set` for each changed key |
| `el` | a `<div>` in the app body; `app.setupSizeChangedNotifications()` handles auto-sizing |
| `signal` | an `AbortController` aborted from `app.onteardown` |
| theme (light/dark) | `app.getHostContext()` / `onhostcontextchanged`, exposed as CSS variables and optionally as a model key |

Python-side mapping for existing `anywidget.AnyWidget` subclasses: `_esm` → ESM (string or file path),
`_css` → CSS, `trait_values(sync=True)` → initial state, traitlets types → the tool's `inputSchema`.
**An existing widget class becomes an MCP tool without changes to its JS.**

---

## 3. The strategies

### A. ESM passed at runtime to one generic "anymcpapp" App (best case) — **feasible, with caveats**

How it works: the HTML resource contains only the AFM runtime (§2) plus the ext-apps SDK. The ESM
text arrives at runtime and is executed by adding an **inline module script**, not a `blob:` import:

```js
// ESM text arrives as data. Rewrite `export default` so the module hands its exports back.
const id = crypto.randomUUID();
const src = rewriteDefaultExport(esm, `globalThis.__afm[${JSON.stringify(id)}]`);
const s = document.createElement("script");
s.type = "module";
s.textContent = src;            // allowed by 'unsafe-inline'
document.head.append(s);
const mod = await waitFor(id);  // { default, render? }
```

`rewriteDefaultExport` uses `es-module-lexer` (pure-JS build `es-module-lexer/js`, **not** the wasm
build, because of §1.1). It replaces the `export default` span with `const __afm_default__ =` and appends
`globalThis.__afm[id] = { default: __afm_default__, render: typeof render !== "undefined" ? render : undefined }`.
Leftover `export` declarations are legal in an inline module and are ignored. Edge cases:
`export { x as default }`, and `export default class X` no longer creating a hoisted binding. Both are
handled from the lexer's export entries.

Where the ESM text comes from (in order of preference):
1. **Server-side registry (recommended).** The model passes a `widget` id (or calls a per-widget
   tool). The view fetches the code with `app.readServerResource("anymcpapp://widget/<id>/esm")` or an
   app-only `anymcpapp_get_widget` tool. The code never passes through the model, the tool result stays
   small, and the view can cache by content hash.
2. In the tool result's `structuredContent.esm` (hidden from the model). Simple, but the size of every
   tool result grows with the bundle.
3. ESM written by the model as a tool argument. "Generative widgets" are possible, but this is a prompt-injection →
   UI-spoofing/phishing vector inside the sandbox. **Off by default**, behind an explicit server flag.

Caveats:
- `import` statements *inside* the ESM (e.g. `import * as d3 from "https://esm.sh/d3@7"`, which is common
  in hand-written AFMs) still need that CDN in `resourceDomains`. The generic app should declare a fixed
  allowlist (e.g. `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, and the server's own origin).
  Arbitrary CDNs can't be added at runtime.
- Bare specifiers (`import "react"`) won't resolve unless an import map is injected (an inline
  `<script type="importmap">` is also `'unsafe-inline'`, but each entry must still point to an allowed origin).
- `import.meta.url` points to the iframe document, so relative imports in the ESM break. That's
  rarely an issue for AFMs, which are usually single self-contained files.
- If a host uses nonces/hashes/`'strict-dynamic'`, the injection is blocked. Fall back to B or C.
- WASM and workers: see §1.1. The host's CSP decides.

### B. URL to an ESM on a known CDN/origin, imported at runtime (next-best) — **feasible, most robust**

The same generic app, but the view runs `await import(url)` where `url` is on an origin in
`resourceDomains`. This is just anywidget's `isHref(esm)` code path (`packages/anywidget/src/load.ts`),
it has no source rewriting, and it matches the official qr-server pattern. Relative imports *inside* the
module work, because they resolve against the CDN URL. Requirements: the origin must be in the static
allowlist and must send CORS headers (jsDelivr, unpkg, and esm.sh all do).

The best version of B is **origin = the MCP server itself**. The Python/TS server serves each
registered widget's bundled ESM and CSS at `/_anymcpapp/<widget>/<hash>.js`, and its own public origin
is in `resourceDomains`/`connectDomains`. That turns the "known domain" requirement into a non-issue,
keeps the HTML tiny (§1.2), and gives immutable, cacheable URLs. Only CSP limits remain (WASM/workers).

### C. ESM provided at build time → a dedicated MCP app (fallback) — **always works where singlefile works**

`npx anymcpapp build widget.js --name my-widget` (or `anymcpapp build` in Python) produces:
- `dist/my-widget.html`: a singlefile bundle of the AFM runtime + SDK + the widget, bundled together
  by Vite/esbuild so bare imports resolve and no source rewriting is needed;
- a generated server (`server.py` using FastMCP, or `server.ts`) with one tool whose `inputSchema` comes
  from the widget's state schema, plus the app-only sync tools;
- `Dockerfile`, `compose.yaml`, and optionally a deploy config (Fly/Cloud Run).

Offer it as a `create-anymcpapp` / GitHub template repo, similar to anywidget's
`packages/create-anywidget`. C gives full control over CSP declarations per widget and no runtime
fragility. It does **not** fix WASM/workers (§1.1), and very large bundles hit the singlefile size
problem. Use C's "split" output mode (small HTML plus assets served by the generated server, i.e. B's
self-origin approach) for those.

### D. Other ideas

- **Hybrid "runtime registry" server (recommended product shape).** One Python package
  (`pip install anymcpapp`) where `anymcpapp.serve(MyWidget, OtherWidget)` registers each
  `anywidget.AnyWidget` subclass as an MCP tool sharing **one** generic HTML resource. ESM is delivered
  via A or B depending on whether `_esm` is a string or a URL/file. No build step and no per-widget HTML:
  anywidget's "no build step" approach carried over to MCP. Strategy C then becomes just "freeze this
  into a deployable artifact".
- **Dynamic tool registration.** A `register_widget` tool that adds a new per-widget tool plus a resource
  with its own CSP, announced via `notifications/tools/list_changed`. This could widen the CSP per widget
  at runtime, but it depends on hosts honoring list-changed and re-reading resources. Treat it as an experiment.
- **`frameDomains` escape hatch.** Have the app nest an `<iframe>` pointing at a page served by the
  widget's own origin (declared in `frameDomains`). The inner page has *its own* CSP, so
  `blob:`/workers/WASM work there, and the AFM runtime bridges `postMessage` ↔ MCP App bridge.
  **This is the most promising path for Vitessce-class widgets (WASM + workers)** if the host
  CSP measured in §5 step 0 turns out to be strict. Hosts may restrict `frameDomains` more strictly in
  review, so verify per host.
- **Reuse anywidget's bridges.** `@anywidget/react`, `svelte`, `vue`, and `signals` should work unchanged,
  since they only consume `model`/`el`. That's a good compatibility test.

---

## 4. Recommendation

1. Build **one AFM runtime for MCP Apps** (`@anymcpapp/runtime`, a small JS module implementing §2) and
   **one generic HTML resource** that uses it. Support both ESM delivery modes: **B** (URL import) as the
   default and **A** (inline-module injection) for string ESM.
2. Build a **Python server package** (`anymcpapp`, FastMCP-based) that accepts existing
   `anywidget.AnyWidget` classes, registers tools, serves widget assets from its own origin, and implements
   the app-only sync tools. A TS/Node equivalent can come later.
3. Add **strategy C** as a CLI/template that freezes the same pieces into a singlefile (or split)
   artifact plus Dockerfile/compose, for hosts or orgs that require static, reviewable bundles.
4. Treat **WASM/workers** as a per-host capability: detect it at runtime (`WebAssembly.validate` plus a
   compile probe, and a `new Worker` probe), report it clearly, and use the `frameDomains` approach where
   it's allowed.

## 5. Next steps

0. **CSP probe app (do this first).** A tiny MCP App that tries every row of the §1.1 table (inline
   module injection, blob/data import, eval, wasm compile, blob worker, CDN import, fetch, nested iframe)
   and reports results via `updateModelContext`/tool call. Run it in Claude (web + desktop), ChatGPT,
   VS Code, Goose, and basic-host. The results decide between A, B, and the iframe approach for
   WASM-heavy widgets.
1. `@anymcpapp/runtime`: the `AnyModel` implementation over `App`, the `render`/`initialize` lifecycle,
   and the ESM loader (URL + inline injection with `es-module-lexer/js`).
2. Python `anymcpapp.serve(...)` + generic resource + app-only tools; demo with an unmodified anywidget
   counter example and one CDN-importing widget (e.g. a d3 chart from esm.sh).
3. `anymcpapp build` + template repo (Dockerfile, compose).
4. Vitessce spike via the nested-iframe approach.
