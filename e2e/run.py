#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "mcp>=1.26,<2",
#     "uvicorn>=0.34.0",
#     "starlette>=0.46.0",
#     "playwright>=1.55",
# ]
# ///
"""
End-to-end test: the real anymcpapp servers (frontend-only npx server and opt-in Python server)
+ the built view runtime, in real browsers, inside an emulated MCP Apps host.

For each (browser x CSP profile x asset delivery):
  - starts `python -m anymcpapp examples/counter/demo_widgets.py:Counter examples/counter/demo_widgets.py:Tripler`
    (delivery "inline": no PUBLIC_URL, ESM sent in the tool result; "url": PUBLIC_URL set,
    ESM served by the server and imported by URL)
  - calls the widget tool over MCP, reads its UI resource, and renders the view in a sandboxed
    iframe whose CSP header is built from the resource's _meta.ui.csp
  - clicks the Counter and checks the server-side state (validator + observer ran in Python),
    then clicks the Tripler and checks the experimental.invoke round trip

Profiles: "claude" = the policy observed on Claude.ai (DESIGN.md §7); "spec" = the spec's strict policy.

    uv run e2e/run.py                                  # build the JS first: (cd js && pnpm run build)
    NODE=/path/to/node uv run e2e/run.py               # if the `node` on PATH is older than 20
    uv run e2e/run.py --browsers chromium --profiles spec --delivery inline
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import functools
import http.server
import sys
import tempfile
import threading
import urllib.request
from pathlib import Path
from urllib.parse import quote

import uvicorn
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from playwright.async_api import Page, async_playwright
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, Response
from starlette.routing import Route

ROOT = Path(__file__).resolve().parent.parent
SERVER_PORT = 3201
HOST_PORT = 3202
SERVER = f"http://localhost:{SERVER_PORT}"
STATIC_PORT = 3203
STATIC = f"http://127.0.0.1:{STATIC_PORT}"  # a different origin, like GitHub Pages
HOST_ORIGIN = f"http://127.0.0.1:{HOST_PORT}"


def _j(xs):
    return " ".join(xs or [])


def csp_spec(c: dict) -> str:
    r, k = _j(c.get("resourceDomains")), _j(c.get("connectDomains"))
    return "; ".join([
        "default-src 'none'",
        f"script-src 'self' 'unsafe-inline' {r}".strip(),
        f"style-src 'self' 'unsafe-inline' {r}".strip(),
        f"connect-src 'self' {k}".strip(),
        f"img-src 'self' data: {r}".strip(),
        f"font-src 'self' {r}".strip(),
        f"media-src 'self' data: {r}".strip(),
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'self'",
    ])


def csp_claude(c: dict) -> str:
    """Shape of the policy observed on Claude.ai (2026-12-09), minus Claude-specific origins."""
    r, k = _j(c.get("resourceDomains")), _j(c.get("connectDomains"))
    return "; ".join([
        "default-src 'self'",
        f"script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: {r}".strip(),
        f"style-src 'self' 'unsafe-inline' {r}".strip(),
        f"img-src 'self' data: blob: {r}".strip(),
        f"connect-src 'self' blob: data: {k}".strip(),
        f"font-src 'self' data: {r}".strip(),
        f"media-src 'self' blob: data: {r}".strip(),
        f"worker-src 'self' blob: {r}".strip(),
        "frame-src blob: data:",
        "base-uri 'self'",
        "object-src 'none'",
    ])


PROFILES = {"claude": csp_claude, "spec": csp_spec}
EXPECTED_LOAD = {("claude", "inline"): "blob", ("spec", "inline"): "inline", ("claude", "url"): "url", ("spec", "url"): "url"}

HOST_PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0">
<iframe id="view" sandbox="allow-scripts allow-same-origin" style="width:100%;height:600px;border:0" src="/view?k=__KEY__"></iframe>
<script>
  const iframe = document.getElementById('view');
  const toolResult = __TOOL_RESULT__;
  window.__host = { log: [], modelContext: [], toolCalls: [] };
  const post = (m) => iframe.contentWindow.postMessage({ jsonrpc: '2.0', ...m }, '*');
  // Host -> view requests (app-provided tools: tools/list, tools/call), as a model's tool call would arrive.
  let nextId = 1000000;
  const waiting = new Map();
  window.__host.callApp = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    post({ id, method, params });
  });
  window.addEventListener('message', async (e) => {
    if (e.source !== iframe.contentWindow) return;
    const msg = e.data;
    if (msg && msg.jsonrpc === '2.0' && !msg.method && waiting.has(msg.id)) {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result);
      return;
    }
    if (!msg || msg.jsonrpc !== '2.0' || !msg.method) return;
    window.__host.log.push(msg.method);
    if (msg.method === 'ui/notifications/initialized') {
      post({ method: 'ui/notifications/tool-result', params: toolResult });
      return;
    }
    if (msg.id === undefined) return;
    try {
      let result = {};
      if (msg.method === 'ui/initialize') {
        result = {
          protocolVersion: msg.params.protocolVersion,
          hostInfo: { name: 'anymcpapp-e2e', version: '0.1.0' },
          hostCapabilities: { serverTools: {}, updateModelContext: { text: {} } },
          hostContext: { theme: 'light', displayMode: 'inline' },
        };
      } else if (msg.method === 'tools/call') {
        window.__host.toolCalls.push(msg.params.name);
        result = await (await fetch('/rpc/tools-call', { method: 'POST', body: JSON.stringify(msg.params) })).json();
      } else if (msg.method === 'ui/update-model-context') {
        window.__host.modelContext.push(msg.params);
      }
      post({ id: msg.id, result });
    } catch (err) {
      post({ id: msg.id, error: { code: -32603, message: String(err) } });
    }
  });
</script></body></html>"""


class Host:
    """Serves one host page + view per registered scenario key."""

    def __init__(self, session: ClientSession):
        self.session = session
        self.scenarios: dict[str, dict] = {}

    def app(self) -> Starlette:
        async def host(request: Request):
            s = self.scenarios[request.query_params["k"]]
            page = HOST_PAGE.replace("__KEY__", quote(request.query_params["k"])).replace(
                "__TOOL_RESULT__", json.dumps(s["tool_result"])
            )
            return HTMLResponse(page)

        async def view(request: Request):
            s = self.scenarios[request.query_params["k"]]
            return HTMLResponse(s["html"], headers={"Content-Security-Policy": s["csp"]})

        async def tools_call(request: Request):
            params = json.loads(await request.body())
            res = await self.session.call_tool(params["name"], params.get("arguments") or {})
            return JSONResponse(res.model_dump(mode="json", by_alias=True, exclude_none=True))

        return Starlette(routes=[
            Route("/host", host),
            Route("/view", view),
            Route("/rpc/tools-call", tools_call, methods=["POST"]),
            Route("/favicon.ico", lambda r: Response(status_code=204)),
        ])


async def poll(page: Page, frame_url_part: str, expr: str, timeout: float = 20.0):
    """Evaluate `expr` (a function string) in the view frame until truthy. (wait_for_function needs eval, which strict CSP blocks.)"""
    frame = next(f for f in page.frames if frame_url_part in f.url)
    for _ in range(int(timeout / 0.1)):
        value = await frame.evaluate(expr)
        if value:
            return value
        await asyncio.sleep(0.1)
    raise TimeoutError(f"timed out waiting for {expr}")


async def run_scenario(page: Page, host: Host, session: ClientSession, key: str, widget: str, args: dict, profile: str):
    res = await session.call_tool(widget, args)
    assert not res.isError, res.content
    tools = {t.name: t for t in (await session.list_tools()).tools}
    uri = tools[widget].meta["ui"]["resourceUri"]
    contents = (await session.read_resource(uri)).contents[0]
    csp_meta = (contents.meta or {})["ui"]["csp"]
    host.scenarios[key] = {
        "tool_result": res.model_dump(mode="json", by_alias=True, exclude_none=True),
        "html": contents.text,
        "csp": PROFILES[profile](csp_meta),
    }
    errors: list[str] = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    await page.goto(f"{HOST_ORIGIN}/host?k={quote(key)}")
    status = await poll(page, "/view", "() => ['ready','error'].includes(globalThis.__anymcpapp?.state.status) && globalThis.__anymcpapp.state.status")
    state = await next(f for f in page.frames if "/view" in f.url).evaluate(
        "() => { const s = globalThis.__anymcpapp.state; return { status: s.status, loadMethod: s.loadMethod, error: s.error, instance: s.instance }; }"
    )
    if status != "ready":
        raise AssertionError(f"view failed: {state['error']}\nconsole errors: {errors}")
    return state, res


async def check_app_tools(page: Page, widget: str, patch: dict, expected: dict):
    """List the view's app-provided tools, then set and get state through them."""
    log = await page.evaluate("() => window.__host.log")
    assert "notifications/tools/list_changed" in log, log
    listed = await page.evaluate("() => window.__host.callApp('tools/list', {})")
    tools = {t["name"]: t for t in listed["tools"]}
    assert set(tools) == {f"{widget}_get_state", f"{widget}_set_state"}, tools
    desc = tools[f"{widget}_set_state"]["description"]
    for key in patch:
        assert f"- {key} (" in desc, desc
    res = await page.evaluate(
        "([name, args]) => window.__host.callApp('tools/call', {name, arguments: args})", [f"{widget}_set_state", patch]
    )
    assert not res.get("isError"), res
    assert {k: res["structuredContent"]["state"].get(k) for k in expected} == expected, res
    got = await page.evaluate("(name) => window.__host.callApp('tools/call', {name, arguments: {}})", f"{widget}_get_state")
    assert {k: got["structuredContent"]["state"].get(k) for k in expected} == expected, got


async def python_scenarios(page_factory, host, session, key, profile, delivery):
    """Python server: validators/observers (save_changes round trip) and experimental.invoke."""
    page = await page_factory()
    state, _ = await run_scenario(page, host, session, f"{key}-c", "counter", {"count": 98}, profile)
    expected = EXPECTED_LOAD[(profile, delivery)]
    assert state["loadMethod"] == expected, f"loaded via {state['loadMethod']}, expected {expected}"
    frame = next(f for f in page.frames if "/view" in f.url)
    for _ in range(3):
        await frame.locator("button").click()
    await poll(page, "/view", "() => document.body.textContent.includes('count is 100 doubled by Python: 200')")
    got = json.loads((await session.call_tool("anymcpapp_get_state", {"instance": state["instance"]})).content[0].text)
    assert got["state"] == {"count": 100, "doubled": 200}, got  # 98 -> 99 -> 100 -> (101 capped to 100)
    await asyncio.sleep(1.0)  # model-context debounce
    ctx = await page.evaluate("() => window.__host.modelContext")
    assert ctx and ctx[-1]["structuredContent"]["state"]["count"] == 100, ctx

    # The model changes state server-side (anymcpapp_set_state): Python runs, the view syncs.
    res = await session.call_tool("anymcpapp_set_state", {"instance": state["instance"], "state": {"count": 7}})
    assert not res.isError, res.content
    assert json.loads(res.content[0].text)["state"] == {"count": 7, "doubled": 14}
    await poll(page, "/view", "() => document.body.textContent.includes('count is 7 doubled by Python: 14')")

    # App-provided tools act on the live view; set waits for Python (validator caps at 100).
    await check_app_tools(page, "counter", {"count": 500}, {"count": 100, "doubled": 200})
    await poll(page, "/view", "() => document.body.textContent.includes('count is 100 doubled by Python: 200')")
    await page.close()

    page = await page_factory()
    state, _ = await run_scenario(page, host, session, f"{key}-t", "tripler", {"value": 14}, profile)
    frame = next(f for f in page.frames if "/view" in f.url)
    await frame.locator("button").click()
    out = await poll(page, "/view", "() => document.querySelector('output')?.textContent")
    assert out.startswith("tripled: 42 (request "), out
    await page.close()
    return state["loadMethod"]


async def npx_scenarios(page_factory, host, session, key, profile, delivery, stateless=True):
    """npx server with an exported anywidget. Default (stateless): state stays in the view, no server calls.
    With --state: the server mirrors the view's state and the model changes it with anymcpapp_set_state
    (the view syncs)."""
    page = await page_factory()
    state, _ = await run_scenario(page, host, session, f"{key}-k", "clicker", {"count": 3, "label": "taps"}, profile)
    expected = EXPECTED_LOAD[(profile, delivery)]
    assert state["loadMethod"] == expected, f"loaded via {state['loadMethod']}, expected {expected}"
    frame = next(f for f in page.frames if "/view" in f.url)
    for _ in range(2):
        await frame.locator("button").click()
    await poll(page, "/view", "() => document.body.textContent.includes('taps: 5')")
    await asyncio.sleep(1.0)  # model-context debounce
    ctx = await page.evaluate("() => window.__host.modelContext")
    assert ctx and ctx[-1]["structuredContent"]["state"] == {"count": 5, "label": "taps"}, ctx
    if not stateless:
        # The server saw the clicks; the model changes the displayed widget server-side and the view syncs.
        got = json.loads((await session.call_tool("anymcpapp_get_state", {"instance": state["instance"]})).content[0].text)
        assert got["state"] == {"count": 5, "label": "taps"}, got
        res = await session.call_tool("anymcpapp_set_state", {"instance": state["instance"], "state": {"count": 6}})
        assert not res.isError, res.content
        await poll(page, "/view", "() => document.body.textContent.includes('taps: 6')")
        bad = await session.call_tool("anymcpapp_set_state", {"instance": state["instance"], "state": {"count": "six"}})
        assert bad.isError and '"count" must be integer' in bad.content[0].text, bad.content
    # App-provided tools: the model reads and changes the live, frontend-only widget.
    await check_app_tools(page, "clicker", {"count": 42, "label": "set by model"}, {"count": 42, "label": "set by model"})
    await poll(page, "/view", "() => document.body.textContent.includes('set by model: 42')")
    await asyncio.sleep(1.0)
    ctx = await page.evaluate("() => window.__host.modelContext")
    assert ctx[-1]["structuredContent"]["state"] == {"count": 42, "label": "set by model"}, ctx[-1]
    bad = await page.evaluate("() => window.__host.callApp('tools/call', {name: 'clicker_set_state', arguments: {count: 'many'}})")
    assert bad.get("isError") and '"count" must be integer' in bad["content"][0]["text"], bad
    calls = await page.evaluate("() => window.__host.toolCalls")
    if stateless:
        assert calls == [], f"frontend-only view called server tools: {calls}"
    else:
        assert calls and set(calls) == {"anymcpapp_comm"}, calls
        # The app tool's change reached the server too.
        got = json.loads((await session.call_tool("anymcpapp_get_state", {"instance": state["instance"]})).content[0].text)
        assert got["state"] == {"count": 42, "label": "set by model"}, got
    await page.close()
    return state["loadMethod"]


class _CorsStaticHandler(http.server.SimpleHTTPRequestHandler):
    """A static host (GET only, CORS like GitHub Pages)."""

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def log_message(self, *args):
        pass


def start_static_host() -> str:
    """`anymcpapp static` the example widget into a temp dir and serve it on STATIC_PORT."""
    site = tempfile.mkdtemp(prefix="anymcpapp-site-")
    subprocess.run(
        [os.environ.get("NODE", "node"), str(ROOT / "js/dist/cli.js"), "static", "--force", "--out", site,
         str(ROOT / "examples/counter/exported/clicker.widget.json")],
        check=True, stdout=subprocess.DEVNULL,
    )
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", STATIC_PORT), functools.partial(_CorsStaticHandler, directory=site))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return site


async def static_scenarios(page_factory, host, session, key, profile, delivery):
    """Widgets published as static files; the local npx server reads the index URL; the view imports from the static host."""
    page = await page_factory()
    await page.goto(f"{STATIC}/index.html")
    configs = await page.evaluate("() => document.getElementById('configs').innerText")
    assert f"npx -y anymcpapp {STATIC}/widgets.json" in configs, configs
    await page.close()
    return await npx_scenarios(page_factory, host, session, key, profile, "url")


SERVERS = {
    "python": (
        ["uv", "run", "--project", str(ROOT / "python"), "anymcpapp", "examples/counter/demo_widgets.py:Counter", "examples/counter/demo_widgets.py:Tripler"],
        python_scenarios,
    ),
    "npx": (
        [os.environ.get("NODE", "node"), str(ROOT / "js/dist/cli.js"), "--http", "--host", "127.0.0.1", "--port", str(SERVER_PORT),
         "examples/counter/exported/clicker.widget.json"],
        npx_scenarios,
    ),
    "npx-state": (
        [os.environ.get("NODE", "node"), str(ROOT / "js/dist/cli.js"), "--http", "--state", "--allow-shared-state", "--host", "127.0.0.1",
         "--port", str(SERVER_PORT), "examples/counter/exported/clicker.widget.json"],
        functools.partial(npx_scenarios, stateless=False),
    ),
    "static": (
        [os.environ.get("NODE", "node"), str(ROOT / "js/dist/cli.js"), "--http", "--host", "127.0.0.1", "--port", str(SERVER_PORT),
         f"{STATIC}/widgets.json"],
        static_scenarios,
    ),
}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--servers", default="npx,npx-state,static,python")
    ap.add_argument("--browsers", default="chromium,firefox,webkit")
    ap.add_argument("--profiles", default="claude,spec")
    ap.add_argument("--delivery", default="inline,url")
    ap.add_argument("--headed", action="store_true")
    args = ap.parse_args()

    if not (ROOT / "python/src/anymcpapp/static/anymcpapp.js").is_file() or not (ROOT / "js/dist/cli.js").is_file():
        sys.exit("not built: run `pnpm run build` in js/")
    if not (ROOT / "examples/counter/exported/clicker.widget.json").is_file():
        sys.exit("run: uv run --project python anymcpapp export examples/counter/demo_widgets.py:Clicker --out examples/counter/exported")

    failures = 0
    rows = []
    for server_kind in args.servers.split(","):
        command, scenarios = SERVERS[server_kind]
        if server_kind == "static":
            start_static_host()
        # Published widgets are always imported from the static host by URL.
        for delivery in ["static"] if server_kind == "static" else args.delivery.split(","):
            env = {**os.environ, "PORT": str(SERVER_PORT), "HOST": "127.0.0.1"}
            env.pop("PUBLIC_URL", None)
            cmd = list(command)
            if delivery == "url":
                env["PUBLIC_URL"] = SERVER  # both servers read PUBLIC_URL
            server = subprocess.Popen(cmd, cwd=ROOT, env=env, stderr=subprocess.DEVNULL)
            try:
                for _ in range(200):
                    try:
                        urllib.request.urlopen(f"{SERVER}/anymcpapp/assets/none", timeout=1)
                    except urllib.error.HTTPError:
                        break  # 404 = server is up
                    except Exception:
                        await asyncio.sleep(0.2)
                async with streamablehttp_client(f"{SERVER}/mcp") as (r, w, _), ClientSession(r, w) as session:
                    await session.initialize()
                    host = Host(session)
                    hs = uvicorn.Server(uvicorn.Config(host.app(), host="127.0.0.1", port=HOST_PORT, log_level="warning"))
                    task = asyncio.create_task(hs.serve())
                    while not hs.started:
                        await asyncio.sleep(0.05)
                    async with async_playwright() as pw:
                        for bname in args.browsers.split(","):
                            browser = await getattr(pw, bname).launch(headless=not args.headed)
                            for profile in args.profiles.split(","):
                                label = f"{server_kind:13} {bname:8} {profile:6} {delivery:6}"
                                try:
                                    method = await scenarios(browser.new_page, host, session, f"{server_kind}-{bname}-{profile}-{delivery}", profile, delivery)
                                    rows.append((label, f"ok (loaded via {method})"))
                                except Exception as e:  # noqa: BLE001
                                    failures += 1
                                    rows.append((label, f"FAIL: {e}"))
                                print(f"[e2e] {rows[-1][0]}  {rows[-1][1]}", flush=True)
                            await browser.close()
                    hs.should_exit = True
                    await task
            finally:
                server.terminate()
                server.wait()

    print(f"\n[e2e] {len(rows) - failures}/{len(rows)} scenarios passed")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    asyncio.run(main())
