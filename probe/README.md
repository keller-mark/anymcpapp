# anymcpapp CSP probe

An MCP App that measures what a host's MCP App sandbox actually allows. Results decide which
`anymcpapp` loading strategy works where (see `../DESIGN.md`).

The view runs ~34 probes in its own frame and ~27 inside a nested iframe served from the MCP
server's origin. It renders a results table, then reports back in two ways:

- **to the server**: the app-only tool `report_probe_results` saves `results/<timestamp>_<host>.json`;
- **to the model**: through `ui/update-model-context`, so you can ask the chat "what did the probe find?".
  The model can also call `get_probe_results`.

| file | role |
|---|---|
| `server.py` | FastMCP server (`mcp<2`): tools `csp_probe`, `report_probe_results` (app-only), `get_probe_results`; UI resource with `_meta.ui.csp`; serves `/static/*` (ESM, wasm, worker, nested frame) with CORS |
| `probe.html` | the view; the server inlines `core-tests.js` and the ext-apps SDK into it at read time (no CDN needed to report) |
| `frame.html` | nested-iframe page, served by the MCP server with its *own* permissive CSP |
| `core-tests.js` | the probes, shared by both frames |
| `harness.py` | local emulated host (Playwright: Chromium/Firefox/WebKit × CSP profiles) → `RESULTS.md` |

## Run locally against emulated hosts

```sh
uv run -p 3.12 probe/harness.py                                    # full matrix
uv run -p 3.12 probe/harness.py --browsers chromium --profiles spec
```

(First run may need `uv run -p 3.12 --with playwright playwright install chromium firefox webkit`.)

The profiles are:
- `spec`: the CSP construction from the spec, built from the resource's declared domains
- `spec+wasm`: `spec` plus `'wasm-unsafe-eval'` and `worker-src blob:`
- `spec-noframes`: `spec`, but the host refuses `frameDomains`
- `basic-host`: the ext-apps reference host

## Run on real hosts

The browser loads static assets and the nested frame from `PUBLIC_URL`, which also goes into the CSP
metadata. **Set it before starting the server.**

**Claude.ai / ChatGPT (remote HTTPS connector):**

```sh
cloudflared tunnel --url http://localhost:3001        # note the https://<name>.trycloudflare.com URL
PUBLIC_URL=https://<name>.trycloudflare.com uv run -p 3.12 probe/server.py
```

Add `https://<name>.trycloudflare.com/mcp` as a custom connector (Claude: Settings → Connectors;
ChatGPT: developer mode → connectors), then ask: *"Run the csp_probe tool."* Wait for the table,
then ask *"call get_probe_results"*, or read `probe/results/*.json`.

**Claude Desktop (stdio):** in `claude_desktop_config.json`:

```json
{ "mcpServers": { "anymcpapp-probe": {
    "command": "uv", "args": ["run", "-p", "3.12", "/ABS/PATH/probe/server.py", "--stdio"] } } }
```

Static assets are then served on `http://localhost:3001`. Browsers treat localhost as potentially
trustworthy, so an https view can still load them.

**VS Code / other HTTP clients:** `uv run -p 3.12 probe/server.py`, then add `http://localhost:3001/mcp`.

**ext-apps basic-host:** `cd references/ext-apps && npm install && npm start` (needs a recent Node).
Then point it at `http://localhost:3001/mcp`.

Interpreting results: the *Observed CSP* box shows the host's real policy, taken from
`securitypolicyviolation` events. The *Host info* box shows `hostInfo` / `hostCapabilities` /
`hostContext`. `hostCapabilities.sandbox.csp` (if the host sends it) lists which declared domains
the host actually approved.
