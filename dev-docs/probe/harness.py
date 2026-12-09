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
Local harness: emulate an MCP Apps host under several CSP profiles and run the probe view in
real browsers (Chromium, Firefox, WebKit) via Playwright.

  1. starts probe/server.py (MCP server + static assets) on :3101
  2. connects as an MCP client, lists tools, reads the UI resource (HTML + _meta.ui.csp)
  3. serves a minimal host page on a *different* origin (127.0.0.1:3102) that embeds the view in
     <iframe sandbox="allow-scripts allow-same-origin">, with a CSP header built from the
     resource metadata, and implements just enough of the host side of the bridge
     (ui/initialize, tools/call -> real MCP server, ui/update-model-context)
  4. collects window.__probeSummary and writes results/local-*.json + RESULTS.md

    uv run probe/harness.py                       # all browsers x all profiles
    uv run probe/harness.py --browsers chromium --profiles spec
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import uvicorn
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from playwright.async_api import async_playwright
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, Response
from starlette.routing import Route

HERE = Path(__file__).parent
RESULTS = HERE / "results"
SERVER_PORT = 3101
HOST_PORT = 3102
SERVER = f"http://localhost:{SERVER_PORT}"
HOST_ORIGIN = f"http://127.0.0.1:{HOST_PORT}"  # different origin from the MCP server


# ---------------------------------------------------------------- CSP profiles

def _j(xs):
    return " ".join(xs or [])


def csp_spec(c: dict) -> str:
    """Exactly the construction in specification/draft/apps.mdx (§CSP Construction from Metadata)."""
    r, k = _j(c.get("resourceDomains")), _j(c.get("connectDomains"))
    return "; ".join([
        "default-src 'none'",
        f"script-src 'self' 'unsafe-inline' {r}".strip(),
        f"style-src 'self' 'unsafe-inline' {r}".strip(),
        f"connect-src 'self' {k}".strip(),
        f"img-src 'self' data: {r}".strip(),
        f"font-src 'self' {r}".strip(),
        f"media-src 'self' data: {r}".strip(),
        f"frame-src {_j(c.get('frameDomains')) or chr(39) + 'none' + chr(39)}",
        "object-src 'none'",
        f"base-uri {_j(c.get('baseUriDomains')) or chr(39) + 'self' + chr(39)}",
    ])


def csp_spec_wasm(c: dict) -> str:
    """Hypothetical host: spec CSP plus 'wasm-unsafe-eval' and blob: workers."""
    return csp_spec(c).replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'") \
        + "; worker-src 'self' blob:"


def csp_basic_host(c: dict) -> str:
    """Mirror of examples/basic-host/serve.ts buildCspHeader()."""
    r, k = _j(c.get("resourceDomains")), _j(c.get("connectDomains"))
    f = _j(c.get("frameDomains"))
    return "; ".join([
        "default-src 'self' 'unsafe-inline'",
        f"script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: {r}".strip(),
        f"style-src 'self' 'unsafe-inline' blob: data: {r}".strip(),
        f"img-src 'self' data: blob: {r}".strip(),
        f"font-src 'self' data: blob: {r}".strip(),
        f"media-src 'self' data: blob: {r}".strip(),
        f"connect-src 'self' {k}".strip(),
        f"worker-src 'self' blob: {r}".strip(),
        f"frame-src {f}" if f else "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
    ])


def csp_spec_no_frames(c: dict) -> str:
    """Spec CSP where the host refuses frameDomains (frame-src 'none')."""
    return csp_spec({**c, "frameDomains": []})


PROFILES = {
    "spec": csp_spec,
    "spec+wasm": csp_spec_wasm,
    "spec-noframes": csp_spec_no_frames,
    "basic-host": csp_basic_host,
}


# ---------------------------------------------------------------- minimal host

HOST_PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>probe harness host</title></head>
<body style="margin:0">
<iframe id="view" sandbox="allow-scripts allow-same-origin" style="width:100%;height:2000px;border:0"
        src="/view?profile=__PROFILE__"></iframe>
<script>
  const iframe = document.getElementById('view');
  window.__hostLog = [];
  window.__modelContext = null;
  window.__toolCalls = [];
  const reply = (id, payload) => iframe.contentWindow.postMessage({ jsonrpc: '2.0', id, ...payload }, '*');
  window.addEventListener('message', async (e) => {
    if (e.source !== iframe.contentWindow) return;
    const msg = e.data;
    if (!msg || msg.jsonrpc !== '2.0' || !msg.method) return;
    window.__hostLog.push(msg.method);
    if (msg.id === undefined) return; // notification
    try {
      let result = {};
      if (msg.method === 'ui/initialize') {
        result = {
          protocolVersion: msg.params.protocolVersion,
          hostInfo: { name: 'anymcpapp-harness', version: '0.1.0' },
          hostCapabilities: { serverTools: {}, updateModelContext: { text: {} }, sandbox: { csp: __CSP_META__ } },
          hostContext: { theme: 'light', displayMode: 'inline' },
        };
      } else if (msg.method === 'tools/call') {
        window.__toolCalls.push(msg.params.name);
        const r = await fetch('/rpc/tools-call', { method: 'POST', body: JSON.stringify(msg.params) });
        result = await r.json();
      } else if (msg.method === 'ui/update-model-context') {
        window.__modelContext = msg.params;
      }
      reply(msg.id, { result });
    } catch (err) {
      reply(msg.id, { error: { code: -32603, message: String(err) } });
    }
  });
</script></body></html>"""


def make_host_app(view_html: str, csp_meta: dict, session: ClientSession) -> Starlette:
    async def host(request: Request):
        profile = request.query_params["profile"]
        page = HOST_PAGE.replace("__PROFILE__", quote(profile)).replace("__CSP_META__", json.dumps(csp_meta))
        return HTMLResponse(page)

    async def view(request: Request):
        csp = PROFILES[request.query_params["profile"]](csp_meta)
        return HTMLResponse(view_html, headers={"Content-Security-Policy": csp})

    async def tools_call(request: Request):
        params = json.loads(await request.body())
        res = await session.call_tool(params["name"], params.get("arguments") or {})
        return JSONResponse(res.model_dump(mode="json", by_alias=True, exclude_none=True))

    return Starlette(routes=[
        Route("/host", host),
        Route("/view", view),
        Route("/rpc/tools-call", tools_call, methods=["POST"]),
        Route("/favicon.ico", lambda r: Response(status_code=204)),
    ])


# ---------------------------------------------------------------- main

async def wait_for_server(url: str, timeout: float = 30):
    import urllib.request
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        try:
            await loop.run_in_executor(None, lambda: urllib.request.urlopen(url, timeout=1).read())
            return
        except Exception:
            await asyncio.sleep(0.3)
    raise RuntimeError(f"server did not come up at {url}")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--browsers", default="chromium,firefox,webkit")
    ap.add_argument("--profiles", default=",".join(PROFILES))
    ap.add_argument("--headed", action="store_true")
    args = ap.parse_args()
    browsers = args.browsers.split(",")
    profiles = args.profiles.split(",")

    env = {**os.environ, "PORT": str(SERVER_PORT), "PUBLIC_URL": SERVER, "HOST": "127.0.0.1"}
    server = subprocess.Popen([sys.executable, str(HERE / "server.py")], env=env)
    host_server = None
    try:
        await wait_for_server(f"{SERVER}/static/rel.js")
        async with streamablehttp_client(f"{SERVER}/mcp") as (read, write, _), ClientSession(read, write) as session:
            await session.initialize()
            tools = {t.name: t for t in (await session.list_tools()).tools}
            print("[harness] tools:", {n: (t.meta or {}) for n, t in tools.items()})
            uri = tools["csp_probe"].meta["ui"]["resourceUri"]
            contents = (await session.read_resource(uri)).contents[0]
            meta = contents.meta or {}
            csp_meta = meta.get("ui", {}).get("csp", {})
            print(f"[harness] resource {uri}: mimeType={contents.mimeType} size={len(contents.text):,} bytes csp={csp_meta}")
            assert csp_meta, "resource contents carried no _meta.ui.csp"

            config = uvicorn.Config(make_host_app(contents.text, csp_meta, session), host="127.0.0.1",
                                    port=HOST_PORT, log_level="warning")
            host_server = uvicorn.Server(config)
            host_task = asyncio.create_task(host_server.serve())
            while not host_server.started:
                await asyncio.sleep(0.05)

            RESULTS.mkdir(exist_ok=True)
            matrix: dict[tuple[str, str], dict] = {}
            async with async_playwright() as pw:
                for bname in browsers:
                    browser = await getattr(pw, bname).launch(headless=not args.headed)
                    for prof in profiles:
                        page = await browser.new_page()
                        page.on("console", lambda m, b=bname, p=prof: m.type == "error" and print(f"  [{b}/{p} console] {m.text[:200]}"))
                        await page.goto(f"{HOST_ORIGIN}/host?profile={quote(prof)}")
                        view_frame = next(f for f in page.frames if "/view" in f.url)
                        # (wait_for_function would itself need eval, which the spec CSP blocks; poll instead)
                        for _ in range(600):
                            if await view_frame.evaluate("() => globalThis.__probeDone === true"):
                                break
                            await asyncio.sleep(0.2)
                        else:
                            raise TimeoutError(f"probe did not finish ({bname}/{prof})")
                        summary = await view_frame.evaluate("() => globalThis.__probeSummary")
                        summary["harness"] = {
                            "browser": bname, "browserVersion": browser.version, "profile": prof,
                            "csp": PROFILES[prof](csp_meta),
                            "hostLog": await page.evaluate("window.__hostLog"),
                            "toolCalls": await page.evaluate("window.__toolCalls"),
                            "modelContextChars": await page.evaluate("JSON.stringify(window.__modelContext||'').length"),
                        }
                        (RESULTS / f"local-{bname}-{prof}.json").write_text(json.dumps(summary, indent=2))
                        matrix[(bname, prof)] = summary
                        n_pass = sum(r["status"] == "pass" for r in summary["results"])
                        print(f"[harness] {bname:8} {prof:14} {n_pass}/{len(summary['results'])} pass; "
                              f"toolCalls={summary['harness']['toolCalls']} reported={summary.get('reported')}")
                        await page.close()
                    await browser.close()

            write_markdown(matrix, browsers, profiles, csp_meta)
            host_server.should_exit = True
            await host_task
    finally:
        server.terminate()
        server.wait()


def write_markdown(matrix, browsers, profiles, csp_meta):
    cols = [(b, p) for p in profiles for b in browsers]
    abbrev = {"chromium": "Cr", "firefox": "FF", "webkit": "WK"}
    sym = {"pass": "✅", "fail": "❌", "skip": "–"}

    def table(get_results, title):
        rows: dict[tuple[str, str], dict] = {}
        for col in cols:
            for r in get_results(matrix[col]):
                rows.setdefault((r["group"], r["id"]), {})[col] = r
        lines = [f"### {title}", "",
                 "| group | test | " + " | ".join(f"{p}<br>{abbrev.get(b, b)}" for b, p in cols) + " |",
                 "|---|---|" + "---|" * len(cols)]
        for (g, t), by in rows.items():
            cells = [sym[by[c]["status"]] if c in by else " " for c in cols]
            lines.append(f"| {g} | {t} | " + " | ".join(cells) + " |")
        return "\n".join(lines)

    out = [
        "# Local probe results (emulated hosts)", "",
        "Generated by `uv run probe/harness.py`. ✅ = works (or, for *expect fail* rows, was correctly blocked).",
        "", f"Resource CSP metadata: `{json.dumps(csp_meta)}`", "",
        "Profiles:", "",
        *[f"- **{p}**: `{PROFILES[p](csp_meta)}`" for p in profiles], "",
        "Browsers: " + ", ".join(f"{b} {matrix[(b, profiles[0])]['harness']['browserVersion']}" for b in browsers), "",
        table(lambda s: s["results"], "View (host-controlled CSP)"), "",
        table(lambda s: (s.get("nestedFrame") or {}).get("results", []),
              "Nested iframe on the MCP server's origin (server-controlled CSP)"), "",
        "### Failure details (first browser per profile)", "",
    ]
    for p in profiles:
        s = matrix[(browsers[0], p)]
        out.append(f"**{p}** ({browsers[0]})")
        out.append("")
        for r in s["results"]:
            if r["status"] == "fail":
                v = f" — CSP: `{'; '.join(r['violations'])}`" if r["violations"] else ""
                out.append(f"- {r['group']} / {r['id']}: `{r['detail'][:160]}`{v}")
        out.append("")
    (HERE / "RESULTS.md").write_text("\n".join(out))
    print(f"[harness] wrote {HERE / 'RESULTS.md'}")


if __name__ == "__main__":
    asyncio.run(main())
