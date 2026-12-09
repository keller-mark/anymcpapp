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

0. **CSP probe app**: built in `probe/` and verified locally (§6). Still to do: run it on real hosts. A tiny MCP App that tries every row of the §1.1 table (inline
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

---

## 6. Probe results: local emulation (2026-12-09)

`probe/harness.py` serves the probe view under four CSP profiles (`spec`, `spec+wasm`,
`spec-noframes`, `basic-host`) in Chromium, Firefox 159, and WebKit, inside
`<iframe sandbox="allow-scripts allow-same-origin">` on an origin other than the MCP server's.
The full matrix is in `probe/RESULTS.md`. All three engines agreed on every row except the late
import map row (see below).

**Confirmed under the spec CSP:**

- ✅ **Strategy A works.** The unmodified AFM counter ESM string, run through an injected inline
  `<script type=module>` with the `export default` rewrite, renders, handles clicks, and calls
  `save_changes`. That includes an ESM that itself `import`s from a declared CDN (esm.sh).
- ❌ anywidget's current loader (`import(blob:)`) and `import(data:)` are blocked
  (`script-src-elem blob`/`data`). So are `eval` and `new Function`.
- ✅ **Strategy B works.** `import()` works from esm.sh, jsdelivr, unpkg, and the MCP server's own
  origin, and relative imports inside a URL-loaded module resolve. `import()` from an undeclared CDN
  and `fetch()` to an undeclared origin are correctly blocked.
- ❌ **WebAssembly is blocked in all forms**: sync compile, async instantiate, and `instantiateStreaming`
  (`script-src wasm-eval`). It works once the host adds `'wasm-unsafe-eval'` (`spec+wasm` profile).
- ❌ **Workers are blocked in all forms**: `blob:` and `data:` workers (`worker-src`), and a
  cross-origin URL worker (the browser's same-origin rule, *regardless of CSP*). The `blob:` +
  `importScripts(server URL)` workaround works once the host allows `worker-src blob:`. `data:` and
  cross-origin URL workers fail in **every** profile, including basic-host.
- ✅ **A nested iframe on the MCP server's origin (`frameDomains`) gets everything back.** Inside it,
  under a CSP the server controls, eval, blob imports, all three WASM paths, and all five worker
  variants pass in all three browsers. It fails only when the host refuses `frameDomains`
  (`spec-noframes`).
- ❌ `crossOriginIsolated` is false everywhere, including the nested frame. **SharedArrayBuffer is
  unavailable**, so threaded WASM (pthreads) is not an option in any mode.
- ✅ Inline `<style>`, `adoptedStyleSheets`, localStorage, IndexedDB, WebGL2, and OffscreenCanvas
  all work, so anywidget `_css` and WebGL viz (deck.gl/Vitessce rendering) are fine.
- ⚠️ An inline `<script type=importmap>` **added after other modules have run** works in
  Chromium/WebKit but not Firefox. CSP isn't the cause (no violation was logged): Firefox doesn't accept
  late import maps. If bare specifiers are needed, put the import map in the HTML *before* any module
  script (so it must be known at resource time), or rewrite bare specifiers to CDN URLs (esm.sh-style).
- ✅ The reporting path works end to end. The ext-apps SDK, inlined into the HTML by rewriting its
  trailing `export{}` (the strategy-A trick applied to a 540 KB bundle), connected to the emulated
  host, called the app-only tool on the real MCP server, and sent `ui/update-model-context`.

**What changes in the design:**

1. Strategies A and B are both supported directly by the spec CSP. **Ship both**, as planned.
2. The **nested-iframe approach moves from "idea" to the main option for WASM/worker widgets
   (Vitessce)**. The runtime should detect `wasm-unsafe-eval`/`worker-src blob:` support, run in-place
   when the host allows it, and otherwise fall back to a server-origin iframe bridged over
   `postMessage`. Caveats: the nested frame is outside the host's CSP (it reached
   `connect-src *` in the test), so hosts may review or deny `frameDomains`. Its storage is also
   third-party-partitioned.
3. Workers in the view need `blob:`. Bundles should build workers as inline-blob workers (the
   Vite `?worker&inline` pattern) or use `importScripts(serverURL)` inside a blob. Never load
   workers by cross-origin URL.
4. The Python `mcp` SDK 2.x renamed `FastMCP` to `MCPServer`. The probe pins `mcp<2`. The
   `qr-server` example's unpinned `mcp>=1.26.0` now resolves to 2.x and fails on import.

**Still unknown:** what Claude (web/desktop), ChatGPT, VS Code, and Goose actually use. See
`probe/README.md` for how to run the probe there; the *Observed CSP* box reports each host's real
policy.

## 7. Probe results: Claude.ai (web, Free plan, Firefox 162 and Chrome 158, 2026-12-09)

Raw data: `probe/results/20261209-104745_Claude.json` (Firefox) and `probe/results/20261209-105138_Claude.json` (Chrome).
**Both browsers gave identical results** (same pass/fail on every row, same CSP; Chrome also
reports a `webrtc 'block'` directive). `hostInfo = {name: "Claude", version: "1.0.0"}`.
View origin: `https://<sha>.claudemcpcontent.com`.

Observed CSP (abridged; `<declared>` = the resource's declared domains):

```
default-src 'self';
script-src  'self' 'unsafe-inline' 'unsafe-eval' blob: data: <declared> https://assets.claude.ai;
style-src   'self' 'unsafe-inline' <declared> https://assets.claude.ai;
connect-src 'self' https://<sha>.claudemcpcontent.com blob: data: <declared connectDomains>;
worker-src  'self' blob: <declared> https://assets.claude.ai;
img-src / font-src / media-src: 'self' (blob:) data: <declared> https://assets.claude.ai;
frame-src   blob: data:;          <- declared frameDomains NOT applied
object-src 'none'; base-uri 'self'; form-action 'self';
frame-ancestors https://claude.ai https://preview.claude.ai app://localhost;
upgrade-insecure-requests; block-all-mixed-content
```

`hostCapabilities.sandbox.csp` reports `resourceDomains` and `connectDomains` as approved and
`frameDomains: []`. Claude also supports `updateModelContext` (text + image), `message`,
`serverTools`, `serverResources`, `openLinks`, and `downloadFile`.

| | Claude.ai |
|---|---|
| eval / new Function | ✅ (`'unsafe-eval'`) |
| `import(blob:)` / `import(data:)` (anywidget's current loader) | ✅ |
| inline-module + `export default` rewrite (strategy A) | ✅ |
| `import()` from declared CDNs / MCP server origin (strategy B) | ✅. Undeclared CDN and fetch correctly blocked. |
| WebAssembly (sync, async, streaming) | ✅ (`'unsafe-eval'` covers wasm) |
| Workers: `blob:` classic + module, blob + `importScripts(server URL)` | ✅ |
| Workers: `data:`, cross-origin URL | ❌ (as everywhere) |
| Nested iframe on MCP server origin | ❌ `frameDomains` is not granted |
| crossOriginIsolated / SharedArrayBuffer | ❌ |
| late import map (Firefox 162) | ✅ (newer Firefox accepts it; the local Firefox 159 failure was a version gap) |
| reporting: app-only `tools/call` + `ui/update-model-context` | ✅ |

**Conclusions for Claude:** Claude's CSP is much looser than the spec default and about as
permissive as basic-host, except for nested frames. So:

1. **anywidget's existing loader (`import(blob:)`) works unchanged in Claude.** The inline-module
   rewrite is still the portable choice for spec-strict hosts, but on Claude either works.
2. **WASM + blob workers work in the view itself**, so Vitessce-class widgets look feasible
   *without* the nested-iframe approach, as long as workers are created from `blob:`
   (inline workers or `importScripts` of a declared origin) and nothing needs SharedArrayBuffer.
3. **The nested-iframe fallback is unavailable on Claude** (`frame-src` ignores `frameDomains`).
   Don't rely on it as the primary WASM path; keep it as a fallback for strict hosts only.
4. Write the runtime to **detect capabilities, not hosts**. The probe's checks (wasm compile, blob
   worker, blob import) are cheap enough to run at startup and choose a loader.

Not yet measured: Claude Desktop, Claude on a paid plan (the CSP could differ by plan), ChatGPT,
VS Code, Goose, Safari as the browser for Claude.ai.

## 8. Runtime implementation (v0.1, 2026-12-09)

Built according to §4, assuming every host behaves like Claude.ai (§7) while still working under
the spec CSP.

- **`js/` (`@anymcpapp/runtime`)**: `McpModel` (anywidget's `AnyModel` with Backbone event
  semantics, Jupyter-style binary buffers), the AFM lifecycle (`initialize`/`render`, cleanups,
  `AbortSignal`, `experimental.invoke` via anywidget's command protocol), and a loader that tries
  `url` → `blob:` import → inline module with an `es-module-lexer/js` export rewrite. Host
  theme/style variables are applied, and state is mirrored to `ui/update-model-context` with a
  debounce. It's bundled with the ext-apps SDK (633 KB minified) and inlined into each UI resource.
- **`python/` (`anymcpapp`)**: `AnyMcpApp.add_widget(cls)` turns an *unmodified*
  `anywidget.AnyWidget` subclass into a tool (public sync traits → optional parameters) plus a
  UI resource (CSP = default CDNs + public URL + origins of absolute imports found in `_esm`).
  Each call creates a real widget instance with a `CaptureComm`. View messages go to
  `Widget._handle_msg`, so validators, observers, `@command`, and `Bytes` traits behave as in
  Jupyter. Captured outgoing messages are returned in the `anymcpapp_comm` result.
- **Wire protocol**: `js/src/protocol.ts` ⇄ `python/src/anymcpapp/_protocol.py`, using Jupyter comm
  message shapes.
- **Improvement over Jupyter**: when a validator coerces the view's value back to the *current*
  value, ipywidgets sends nothing and the front end goes stale. anymcpapp reconciles and sends
  Python's value (`_comm.reconcile`).
- **Tests**: 28 JS unit tests, 12 Python tests (in-memory MCP client against the real server), and
  `e2e/run.py`, which passes 12/12 (Chromium/Firefox/WebKit × Claude/spec CSP × inline/url
  delivery, including a CDN import and `experimental.invoke`).

**Known limitations / next steps**

1. **No server push.** Trait changes made in Python *outside* a view round trip (timers, threads,
   a later tool call) don't reach an open view. Each widget tool call renders a new instance.
   Options: have the view poll an app-only tool, or use the host re-sending tool results.
2. Instances live in process memory (LRU, default 512). After a restart, or on another replica,
   the view's `restore` re-creates the instance from its state, but Python-only (non-sync) state
   is lost.
3. Widget constructors must accept `**kwargs` (the comm is passed as `comm=`).
4. Unsupported: widget references (`host.getWidget`/`getModel`, `widget_manager.get_model`),
   so no composite ipywidgets; relative imports in file-based `_esm`; and re-exports in string ESM
   on spec-strict hosts (they work on Claude via `blob:`).
5. Payload limits: FastMCP's default 4 MB request body caps a single comm message, and host-side
   limits on tool results are unknown. Large data should be fetched by the widget from
   `connectDomains`, not sent through traits.
6. Next: run the e2e demo on Claude.ai through a tunnel; add a URL-loaded runtime option when
   `public_url` is set (to shrink the HTML resource); try a WASM/worker-heavy widget (Vitessce).

## 9. Frontend-only by default (2026-12-09)

Decision: we don't want to host or maintain servers for everyone's widgets. MCP Apps always need
*an* MCP server (the host reads `ui://` resources from it), but for widgets whose logic is in the
ESM it can be stateless and trivial, and run on each user's machine.

- **Default: `npx anymcpapp`** (`js/src/server/`). A stateless server: each widget is a tool that
  validates its arguments against a JSON Schema, fills defaults, and echoes them as initial state
  with `backend: false`. The runtime then keeps state in the view (`McpModel` with no transport),
  still mirrors changes into the model's context, and fails `experimental.invoke` fast. Built on
  the MCP TS SDK v2 `createMcpHandler` (web `Request`/`Response`), so the same code serves stdio,
  Node HTTP (`toNodeHandler`), or a serverless runtime. It also answers 2025-protocol clients
  (stateless fallback). Assets served by URL are named by content hash and recomputed on a cache
  miss, so this works across serverless isolates.
- **Widget manifest** (`*.widget.json`): name, description, esm/css (path, URL, `npm:` →
  jsDelivr), `inputSchema`, `initialState`, `csp`, `modelContext`. The CLI also accepts a bare ESM
  file, URL, or npm specifier (any object as initial state).
- **Bridge from Python**: `uvx anymcpapp export module:Class` writes ESM/CSS/manifest from an
  anywidget class (schema from traits, remaining defaults as `initialState`). It warns about
  validators, observers, commands, and binary traits, which can't run frontend-only.
- **Opt-in: the Python server** (`uvx anymcpapp module:Class`), unchanged apart from
  `backend: true`, for widgets that need Python. It's run by whoever needs it.
- **Verified**: 41 JS tests, 14 Python tests, the packed npm tarball via `npx --package` (stdio session
  from a clean directory), the wheel via `uvx`, and e2e 24/24 (npx + Python servers × 3 browsers ×
  Claude/spec CSP × inline/url delivery; the frontend-only view makes no server tool calls).
- **Not done**: publishing to npm/PyPI (the `anymcpapp` name is unchecked on both), and a real-host
  (Claude.ai) run of the npx server.

## 10. Serverless deployments without a maintained server (2026-12-09)

**Can static hosting (GitHub Pages, S3) stand in for an MCP server? No.** Streamable HTTP, even
stateless, is a JSON-RPC POST, and the response must echo the request `id` and depend on `method`
and tool arguments. Static hosts serve GET/HEAD only (an S3 REST POST is a form upload), and
CloudFront Functions can't read request bodies. The 2026-07-28 protocol's cacheable results are
cache hints on POST responses, not GET-able URLs (checked in SDK v2.5). The nearest no-code option
is an API Gateway mock integration with VTL mapping templates, but it's AWS-only and hard to
maintain. So we generate small serverless projects instead.

- **`uv run serverless/scaffold.py <target> <widget...>`** renders the Jinja templates in
  `serverless/templates/_common/` and `serverless/templates/<target>/` (one `*.jinja` file per
  generated file, so the IaC reads as itself) and copies the widgets into `widgets/` (normalized
  manifests + sources). The project gets `src/app.js` (`createAnyMcpApp`), the platform entry point
  and config, a README, and npm scripts `widgets`, `local` and `deploy`; `npm run widgets`
  (`anymcpapp bundle`) writes `src/widgets.generated.js` (sources inlined, so no filesystem access
  or text-import loaders are needed). This was first a `scaffold` command in the npm CLI with the
  templates as TS strings; it moved to Jinja + uv (issue #1) so the templates are plain files.
  - `cloudflare`: `wrangler.jsonc`, `export default {fetch}`. It runs on workerd without
    `nodejs_compat` (the SDK ships workerd shims and a Workers-safe validator), and the upload is
    288 KiB gzipped (limit 3 MB).
  - `aws`: SAM `template.yaml` (nodejs22.x arm64, esbuild ESM build with a `require` banner,
    Function URL `AuthType: NONE`) + `samconfig.toml` (`resolve_s3`, so `sam deploy` needs no
    `--guided`), with the stack output `McpUrl`. Since Oct 2025, public Function URLs need
    `lambda:InvokeFunction` (with `lambda:InvokedViaFunctionUrl`) as well as
    `lambda:InvokeFunctionUrl`. The SAM transform (checked with samtranslator 1.118) generates
    both, so the template declares neither. The app sends its own CORS headers, so the URL
    has no CORS config. `esbuild` is a regular dependency because `sam build` installs only
    production dependencies.
  - `vercel`: `api/mcp.js` exporting web `GET/POST/DELETE/OPTIONS` handlers, plus `vercel.json` (a `/mcp`
    rewrite, `public/` output).
  - `netlify`: Functions v2 (`export default (req) => Response`, `config.path = "/mcp"`).
  - `deno`: `Deno.serve(app.fetch)`. npm packages come from package.json.
  - `gcp`: Functions Framework + `toNodeListener`, deployed by `gcloud functions deploy --gen2`.
- **Adapters** (`anymcpapp/adapters`): `toLambdaHandler` (Function URL / HTTP API v2 and REST API
  v1 events, base64 bodies, cookies) and `toNodeListener` (`node:http`, Express, and Functions
  Framework, preferring `rawBody` when middleware has consumed the stream). Responses are
  buffered, which is fine because stateless MCP responses always end.
- **Routing** now matches any path ending in `/mcp` (and `/anymcpapp/assets/` anywhere), for
  `/api/mcp`, API Gateway stages, and Cloud Functions URL prefixes.
- **Verified** (`e2e/serverless/run.sh`; nothing deployed, no accounts): each target is scaffolded
  from the examples, installed against the packed tarball, run locally, and checked with an MCP
  client (`js/scripts/check-endpoint.mjs`: tools/list, tools/call state, resource HTML with the
  runtime). Cloudflare runs in `wrangler dev` (workerd), Netlify in `netlify dev --offline`, Deno
  under `deno run`, and GCP in `functions-framework`. Vercel is checked with `vercel build` and then
  its traced output's handlers (`vercel dev` needs a login). AWS gets `sam validate --lint`, then
  `sam build`, then the built bundle behind an emulated Function URL (`sam local` needs Docker).
  All six pass; there are also 57 JS unit tests (adapters round-trip MCP through Lambda events and
  `node:http`).
- **Not verified**: real deployments to each platform (they need the user's accounts) and the free-tier
  numbers, which come from the platforms' pricing pages and change over time. Deno Deploy's "auto"
  `nodeModulesDir` was only exercised with a published-style dependency in principle: the local
  test uses `--node-modules-dir=manual` because of the `file:` tarball.

## 11. Static publishing + the generic local runner (2026-12-09)

This answers "can I deploy only static files?" for clients that run local MCP servers. The
widget author publishes static files, and each user's client runs the published npm package
over stdio, pointed at them. Nobody runs anything server-side.

- **`anymcpapp static <widget...> --out docs`** (`js/src/server/static.ts`) writes:
  - each widget's ESM/CSS and normalized manifest;
  - `widgets.json` (`{"widgets": ["./counter.widget.json", ...]}`);
  - `index.html`, which renders client config for `new URL("widgets.json", location.href)`, so it
    is right wherever the folder is hosted;
  - `.nojekyll`.
  Absolute `import` origins found in the ESM are written into the manifest's `csp`, because once
  the ESM is served by URL the server never sees its text.
- **Manifest URLs in the CLI** (`loadWidgets` in `node.ts`): any `.json` spec that is a URL is fetched
  at startup. A file may be a single manifest, an array, or an index (`{widgets: [...]}`) whose
  string entries are themselves manifest paths/URLs (recursive). Remote `esm`/`css` resolve against
  the manifest URL and stay `{url}` sources, so the view imports them from the static host. Its
  origin enters the CSP via the existing `computeCsp`. Local index files work the same way.
- **Trade-offs**:
  - URL delivery needs the host to send CORS (GitHub Pages sends `Access-Control-Allow-Origin: *`)
    and the MCP host to honor `resourceDomains`. Claude.ai does (§7).
  - Updates reach users without any action: the view imports from the site each time, and the
    manifest is re-read at each server start.
  - Remote (web/mobile) clients can't use this. That's what §10 is for.
- **Verified**:
  - 67 JS unit tests, including export → a GET-only CORS static server → `loadWidgets` → MCP
    round trip, and checks that only GETs reach the host.
  - Browser e2e `static` server kind: `anymcpapp static` into a temp dir, served by a separate-origin
    GET-only CORS host. Its `index.html` shows the right command, and the view imports the widget from
    that origin in Chromium/Firefox/WebKit under both Claude's and the spec's CSP (6/6).
  - A stdio session from a clean directory via `npx --package <tgz> anymcpapp <url>/widgets.json`.
  - Not tested: a real GitHub Pages site.

## 12. Telling the model about state, and letting it get/set state (2026-12-09)

Goal: the model should know which widget state ("traitlets") exists and how it can read and change
it while the widget is displayed. Before this change it got the initial state in the tool result
and the user's changes via `ui/update-model-context`. With the Python server it could also read
state with `anymcpapp_get_state`. It could not change a displayed widget.

- **Information** (`js/src/describe.ts`, mirrored in `python/src/anymcpapp/_describe.py`, same wording):
  - Widget tool descriptions list each state key from the schema: type (enum, anyOf and array
    items rendered), default, and description. They also say how to read and change state after
    display, which depends on the backend.
  - The tool result repeats the current state and how to change it.
  - The payload carries `state_schema`, which the Python server now builds from the traits (moved
    `input_schema` from `_export.py` to `_widget.py`).
- **App-provided tools** (MCP Apps *draft* "App-Provided Tools"; ext-apps 2.0.4 implements them):
  - The view declares the `tools` capability and serves `tools/list` / `tools/call` for
    `<widget>_get_state` and `<widget>_set_state`. It sends `notifications/tools/list_changed`
    once a widget is mounted.
  - `set` validates against `state_schema` (closed schemas reject unknown keys; JSON types; enums),
    then `McpModel.setMany` + `save_changes()`. With a backend, `set` awaits `flush()`, so the result
    reflects Python validators and observers.
  - `setMany` assigns every key before emitting `change:*`, like one Jupyter update message.
    Setting keys one at a time broke widgets whose `change:count` handler also reads `label` (found
    by e2e).
  - Neither the stable spec nor ext-apps lets a host advertise app-tool support, so descriptions
    say "if your client lists them". **Unknown whether Claude.ai calls app tools yet**; worth
    probing.
- **Python server-side set**: `anymcpapp_set_state(instance, state)`.
  - It checks keys against the schema (no private, binary or unknown keys), then
    `setattr` under `hold_sync()` so validators and observers run.
  - Captured outgoing updates are queued on the instance (`pending`). They're delivered before the
    view's next comm reply, or by a `sync` comm message.
  - The view polls `sync` only for backend widgets that ask (`sync_interval_ms`, default 2000;
    `AnyMcpApp(sync_interval_ms=0)` disables it). It polls only while visible, backs off ×1.5 to
    30 s when idle, resets on activity, and stops on teardown or remount.
  - Polling is the only way to reach an already-rendered view: MCP Apps has no host→view push for
    other tool calls.
- **Frontend-only without app tools**: there is no server state to change, so the model is told
  to call the widget tool again with the full desired state (a new copy is displayed).
- **Verified**:
  - 77 JS tests, including app tools (list, get, set, validation, batching, backend flush), sync
    polling with backoff and teardown, and describe text.
  - 17 Python tests, including set_state validators/observers/errors, sync, pending-before-update
    ordering, descriptions, and payload.
  - Browser e2e 30/30. The emulated host now issues host→view `tools/list` / `tools/call` like a real
    host would.
    - npx and static: the model sets the Clicker through app tools, the view re-renders, the model
      context updates, bad types are rejected, and there are no server calls.
    - Python: `anymcpapp_set_state` → the view syncs and shows Python's observer result. The app
      tool's set returns the validator-capped value.


## 13. One CLI vocabulary for both servers (2026-12-09)

README Usage is now a matrix of starting point (ESM string, hosted ESM URL, Python script with a
class, manifest) × scenario (stdio via npx, stdio via Python, HTTP serverless, HTTP Python server).
To make every cell a single command:

- The Python CLI accepts `path/to/script.py:Class` (loaded by file path, with the script's
  directory on `sys.path`) as well as `module:Class`.
- The Python CLI also accepts every `npx` spec: manifests and indexes (path or URL),
  directories, AFM files, ESM URLs, and `npm:` specifiers.
  - `_synth.py` builds an `AnyWidget` subclass from them. `inputSchema` properties become typed
    sync traits (integer→Int, number→Float, string→Unicode, boolean→Bool, array→List,
    object→Dict, enum→Enum, otherwise Any) with defaults and help, and `initialState` keys
    become Any traits.
  - Remote manifests keep `esm`/`css` as URLs.
  - This gives non-Python widgets server-side state, so `anymcpapp_set_state` works on any host.
  - A bare ESM has no declared keys, so the README points to manifests for declaring state.
- ESM strings: the CLIs take files, because stdin is the stdio transport. The README says to save
  the string as `widget.js`. The library APIs take strings directly (`{esm: {text}}`, `_esm = "…"`).
- **Verified**:
  - Python CLI over HTTP for all four inputs, plus stdio for both CLIs with all four inputs
    (Python classes via `export` for npx).
  - `scaffold` from a `.js` file and from a URL.
  - The hosted ESM was served from a separate local CORS origin.
  - 22 Python tests (5 new in `test_synth.py`).

## 14. One-click installs: MCP Bundles (.mcpb) for the stdio scenarios (2026-12-09)

`uv run mcpb/build.py {node|python} <widget...>` writes a `.mcpb` (a zip with `manifest.json` at
the root) that Claude Desktop installs on double-click. It follows the `serverless/scaffold.py`
pattern: a uv script, Jinja templates for the code files (`mcpb/templates/{node,python}`), and
`load_widgets` / `widget_files` reused from `scaffold.py`. The manifest is built as a dict.

- **node** (stdio · npx), manifest 0.3, `server.type = "node"`:
  - The widgets are rendered to `widgets.generated.js` (sources inlined) plus an entry that calls
    `serveStdio(createAnyMcpApp(...))`. esbuild bundles both with `js/dist` into one ESM file,
    `server/index.mjs` (1.6 MB, 335 KB zipped; a `require` banner for CJS deps).
  - The bundle has no `node_modules` and needs no install: Claude Desktop runs it with its
    built-in Node.js.
  - `tools` lists the widgets.
  - Python classes are rejected with a pointer to `export`.
- **python** (stdio · Python), manifest 0.4, `server.type = "uv"` (experimental in MCPB):
  - `"python"` bundles must vendor site-packages, and MCPB's own docs say that can't portably
    include compiled deps such as pydantic, which mcp needs. So we use `uv`: the bundle has a
    `pyproject.toml` (`[tool.uv] package = false`; anymcpapp's deps plus `--with`), and the host
    runs `uv run --directory ${__dirname} server/main.py`.
  - anymcpapp (with the built view runtime) is vendored under `server/`, since it's not on PyPI yet.
  - `script.py:Class` scripts are copied in; `--include` adds the modules they import.
    `module:Class` needs `--with <package>`.
  - Manifest/ESM specs are normalized into `server/widgets/` and served as a directory.
  - `tools_generated: true` when classes are involved, because tool names are only known after
    import.
- **Verified** (`mcpb/test_build.py`, 3 tests; also by hand):
  - Both manifests pass `npx @anthropic-ai/mcpb validate`.
  - Both servers ran from the unzipped bundle over stdio in a clean directory, exactly as their
    `mcp_config` says (`js/scripts/check-stdio.mjs`).
  - Node: Node 24 and Node 20.
  - Python: `uv run --directory` resolved 51 packages from PyPI; class and manifest widgets both
    served with `backend=true`.
- **Not verified**: installing by double-click in Claude Desktop itself, including whether the
  installed version supports manifest 0.4 `uv` bundles. Bundles are unsigned (`mcpb sign` can sign
  them).


## 15. Server-side state for the npx server (stdio and serverless) (2026-12-09)

Observed in Claude.ai: the model was asked to change a displayed frontend-only counter and called
the widget tool again, which showed a second copy. Its tool description told it to use
`counter_set_state` "if your client lists it", otherwise re-call the widget. Claude's host
capabilities say nothing about app-provided tools, and the model evidently did not see them. So
the model knew how to change state; it had no tool that changed the displayed widget.

The npx server now keeps state too, using the protocol the Python server already uses, so the
view runtime needed almost no changes:

- `createAnyMcpApp(widgets, { state })`: a `StateStore` (`js/src/server/state.ts`). Default
  `memoryStore()` (LRU, 1000 instances); `keyValueStore(kv)` adapts any string KV with
  expiry (Cloudflare KV fits directly); `state: false` / `--stateless` restores the old behavior.
  Records are JSON: `{widget, state, pending}`, with binary values as `{state, buffer_paths, buffers}`.
- Tools (only when stateful): `anymcpapp_comm` (`visibility: ["app"]`), `anymcpapp_get_state`,
  `anymcpapp_set_state`. Widget names may not clash with them.
  - The view's comm `update` merges into `state`. Keys it sets are dropped from `pending`,
    because the view's value is newer.
  - `set_state` validates with `validatePatch` against the widget's `inputSchema`, then merges
    into `state` and `pending`.
  - `pending` goes back on the view's next comm reply or `sync` poll (`sync_interval_ms`, default
    2000, `--sync-interval`).
  - Comm `custom` (`model.send`) gets no reply. Unknown instances return `unknown_instance`, and
    the view retries with `restore`, as with Python.
  - Operations on one instance are serialized within a process; across processes the store is
    last-writer-wins.
- Payload: `backend: true` plus a new `python: false`. It keeps `experimental.invoke` failing
  fast, and it drops "Python validators" from the descriptions (`toolDescriptionSuffix({python})`,
  `appToolDescriptions(..., python)`). Python payloads omit it (= backend), so the Python side is
  unchanged.
- **Serverless caveat:** a memory store is per instance. The view always recovers through
  `restore`, but `set_state` fails with "unknown widget instance" if the call lands on an instance
  that never saw the widget. Use `keyValueStore` (watch free-tier write limits: every user change
  is a write) where the platform doesn't reuse warm instances.
- **Verified**:
  - 79 JS tests (9 new in `server.test.ts`: comm/sync, pending precedence, validation, restore,
    binary, shared KV store across app instances, LRU, reserved names).
  - Browser e2e 42/42: new `npx-stateless` server kind. `npx` now checks that clicks reach the
    server and that `anymcpapp_set_state` updates the view.
  - `e2e/serverless/run.sh`: `check-endpoint.mjs` now does a comm → set_state → sync round trip.
    It passes on Cloudflare (wrangler dev), AWS, Vercel, Deno and GCP. `netlify dev` runs each
    call in a fresh context, so set_state reports "another instance" there, the caveat above.
- **Not verified:** in Claude.ai itself (expected to work: the Python server's `anymcpapp_set_state`
  and view polling use the same host paths).

## 16. Scoping stored state to the connection/session (2026-12-09)

Before this, any caller that knew an instance id could read, change, or `restore` it. With a shared
`keyValueStore` that meant across all users of a deployment.

- Every record is stored under a scope, keyed `<sha256(scope)[:32]>:<instance>`, so one store can
  serve everyone. Records are read and written only through `scoped(store, scope)`; the per-process
  lock key includes the scope too.
- **What a scope is.** `createServer(ctx)` resolves it once per server, and `createMcpHandler`
  passes `McpRequestContext`:
  - HTTP with `authInfo`: `[clientId, extra.sub]`.
  - Anonymous HTTP (`requestInfo` only): `"http"`. HTTP MCP is per-request with no session id
    (this SDK's `createMcpHandler` is stateless in both protocol eras), so nothing more specific
    exists to bind to. The unguessable 128-bit instance id is the boundary, as it was.
  - No ctx (stdio, in-process transports): a random id per `createServer()` call, i.e. per
    connection.
  - Override: `scope: (ctx) => string | undefined`.
  - The model's tool calls and the view's `callServerTool` go through the same host connection or
    credentials, so they share a scope.
- Other scopes' instances answer exactly like missing ones ("unknown widget instance" /
  `unknown_instance`), so ids can't be probed. `restore` only writes into the caller's own scope.
- Instance ids must be 32 hex digits. Anything else is never looked up or stored (no planting
  arbitrary keys via `restore`).
- **Verified:**
  - 82 JS tests. New: two connections to one app can't read, write, or comm each other's widgets
    (a restore stays in the caller's own scope). Auth principals and custom scopes are kept apart.
    Malformed ids are rejected and nothing is stored. Over real Streamable HTTP, separate requests
    and a second anonymous client share the scope.
  - Browser e2e 30/30 (npx, npx-stateless, static).
  - Serverless emulators: unchanged from §15 (5 round trips ok; `netlify dev` needs a shared
    store).
  - stdio and `.mcpb` checks pass.
- **Not done:** the Python server still keys instances by id alone (same capability model as
  anonymous HTTP here).

## 17. Server-side state is opt-in; stateless re-render is the default (2026-12-09)

Concerns with §15-16 as the default: serverless free-tier limits (a write per user change, a
request per poll) and holding user state on a server. The npx server is now stateless by default
again:

- `createAnyMcpApp`'s `state` defaults to none. Opt in with `state: memoryStore()` or
  `keyValueStore(kv)`, or the CLI's `--state` (replaces `--stateless`). Scaffolded serverless
  projects and `.mcpb` bundles are stateless.
- Default behavior, as documented in USAGE "Changing a displayed widget":
  - To change a displayed widget, the model calls the widget tool again with the full state, and
    a new copy is shown.
  - On hosts with app-provided tools, the view's `<widget>_set_state` changes it in place.
  - The user's changes reach the model through `ui/update-model-context`, which Claude reads
    ("Reading widget context"), so the model can carry them into the new copy.
- The descriptions shown to the model already say this for `backend: false` (`describe.ts`).
- Kept for later (discussed, not built): moving state between views in the browser
  (`BroadcastChannel`, if views of one conversation share an origin on Claude), and a relay that
  stores only the model's pending changes, briefly.
- **Verified:**
  - 82 JS tests. State tests now opt in; the default tests check there are no state tools and that
    the description says to call the tool again.
  - Browser e2e 42/42: `npx` is stateless, and the new `npx-state` kind runs with `--state`.
  - stdio check, both ways: default 1 tool with `backend=false`; `--state` 4 tools.
  - Scaffold and `.mcpb` tests: 15 passed.

## 18. Portability of `.mcpb` bundles (2026-12-09, issue #6)

Question: does a `.mcpb` built on one machine work for other users? Yes, by construction. The
answer and the rules for authors are in USAGE "Portable `.mcpb` bundles".

- Nothing machine-specific goes into a bundle:
  - The manifest's `mcp_config` uses `${__dirname}`.
  - `node`: esbuild inlines the `js/dist` imports, which the entry references by absolute path, so
    no path survives. The server is pure JS, so the bundle lists all three platforms.
  - `python`: `main.py` resolves bundled specs relative to its own directory. uv resolves
    `pyproject.toml` on the user's machine, so wheels match their platform.
- What can still break portability is what authors point at: local paths in `--with`, files a
  script reads outside the bundle, and ESM with relative/bare imports (already broken anywhere,
  since local ESM loads from a `blob:` URL). Remote sources (URLs, `npm:`, CDN imports, PyPI
  deps) are fetched by each user, so we advise pinning versions.
- `build.py` now warns (doesn't fail) when a `--with` requirement is a local path (`.`, `./x`,
  `/x`, `~/x`, `C:\x`, `-e ...`, `file:` URLs). A relative path would resolve against the
  unpacked bundle, and an absolute one exists only on the builder's machine. It's a warning
  because the builder may be testing a bundle for their own machine.
- **Verified:** `mcpb/test_build.py::test_non_portable_with` (local vs PyPI/git/https
  requirements). Built a python bundle with `--with ./mypkg` by hand: the warning is printed and
  the bundle is still written. All 4 `mcpb` tests pass (Node 24).
