#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "mcp>=1.26,<2",
#     "uvicorn>=0.34.0",
#     "starlette>=0.46.0",
# ]
# ///
"""
anymcpapp CSP probe: an MCP App that measures what a host's sandbox actually allows
(inline-module injection, blob/data imports, eval, WASM, workers, CDN imports, nested iframes...).

The view runs every probe, renders a table, then reports the results back to this server
(app-only tool `report_probe_results`, saved under ./results/) and into the model's context.

    uv run probe/server.py                      # http://localhost:3001/mcp
    PUBLIC_URL=https://<tunnel> uv run probe/server.py   # when the host is remote (Claude, ChatGPT...)
    uv run probe/server.py --stdio              # stdio transport (static assets still served on PORT)
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any

import uvicorn
from mcp.server.fastmcp import FastMCP
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, Response

HERE = Path(__file__).parent
STATIC = HERE / "static"
RESULTS = HERE / "results"
VIEW_URI = "ui://anymcpapp-probe/view.html"

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "3001"))
# The origin the *browser* uses to reach this server (static assets, nested frame, fetch probes).
PUBLIC_URL = os.environ.get("PUBLIC_URL", f"http://localhost:{PORT}").rstrip("/")

CDNS = ["https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com"]

# What the view asks the host for. Everything the probe expects to work must be declared here;
# https://ga.jspm.io and https://api.github.com are deliberately left out.
VIEW_CSP = {
    "resourceDomains": [*CDNS, PUBLIC_URL],
    "connectDomains": [*CDNS, PUBLIC_URL],
    "frameDomains": [PUBLIC_URL],
}

# CSP for pages this server serves itself (the nested frame). Permissive on purpose: it shows
# what a widget could do if it ran in a frame whose policy *we* control.
FRAME_CSP = "; ".join([
    "default-src 'self'",
    f"script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data: {' '.join(CDNS)}",
    "worker-src 'self' blob: data:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src *",
    "frame-ancestors *",
])

WASM_ADD = bytes([
    0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7F, 0x7F, 0x01,
    0x7F, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0A, 0x09,
    0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6A, 0x0B,
])


def _sdk_inline() -> str:
    """The ext-apps SDK bundle, with its trailing `export{...}` rewritten into a global
    so it can run as an inline module (the same trick strategy A uses for widget ESM)."""
    src = (STATIC / "vendor" / "app-with-deps.js").read_text()
    m = list(re.finditer(r"export\s*\{([^}]*)\}\s*;?\s*$", src))
    if not m:
        raise RuntimeError("could not find export clause in app-with-deps.js")
    clause = m[-1]
    pairs = []
    for part in clause.group(1).split(","):
        local, _, exported = part.strip().partition(" as ")
        pairs.append(f"{json.dumps(exported or local)}: {local}")
    body = src[: clause.start()] + "\nglobalThis.__ExtApps = {" + ", ".join(pairs) + "};\n"
    return body.replace("</script", "<\\/script")


def _core_tests() -> str:
    return (HERE / "core-tests.js").read_text().replace("</script", "<\\/script")


def build_view_html() -> str:
    html = (HERE / "probe.html").read_text()
    return (
        html.replace("/*__CORE_TESTS__*/", _core_tests())
        .replace("/*__EXT_APPS_SDK__*/", _sdk_inline())
        .replace("__SERVER_ORIGIN__", PUBLIC_URL)
    )


def build_frame_html() -> str:
    html = (HERE / "frame.html").read_text()
    meta = f'<meta name="x-served-csp" content="{FRAME_CSP}">'
    return html.replace("<head>", "<head>" + meta, 1).replace("/*__CORE_TESTS__*/", _core_tests())


mcp = FastMCP("anymcpapp CSP probe", stateless_http=True, host=HOST, port=PORT)


@mcp.tool(meta={"ui": {"resourceUri": VIEW_URI}, "ui/resourceUri": VIEW_URI})
def csp_probe() -> str:
    """Open the anymcpapp CSP probe. It tests what this chat host's MCP App sandbox allows
    (inline scripts, blob/data imports, eval, WebAssembly, workers, CDN imports, nested iframes)
    and reports the results. Afterwards, call get_probe_results to read them."""
    return (
        "The CSP probe view is running in the UI. It takes ~10-30 seconds, then shows a results table "
        "and sends the results to the server. Call get_probe_results afterwards to read them."
    )


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
def report_probe_results(summary: dict[str, Any]) -> str:
    """(App-only) Store results reported by the probe view."""
    RESULTS.mkdir(exist_ok=True)
    host = (summary.get("hostInfo") or {}).get("name") or "unknown-host"
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(host))[:40]
    path = RESULTS / f"{time.strftime('%Y%m%d-%H%M%S')}_{safe}.json"
    path.write_text(json.dumps(summary, indent=2))
    print(f"[probe] saved results from host={host!r} -> {path}", file=sys.stderr)
    return f"saved {path.name}"


@mcp.tool()
def get_probe_results(limit: int = 1) -> str:
    """Return the most recent CSP probe result(s) reported by probe views."""
    # Only results reported by real views (not the harness's local-*.json copies), newest last.
    files = sorted((f for f in RESULTS.glob("*.json") if not f.name.startswith("local-")) if RESULTS.exists() else [],
                   key=lambda f: f.stat().st_mtime)[-max(1, limit):]
    if not files:
        return "No probe results reported yet. Run csp_probe first and wait for the view to finish."
    out = []
    for f in files:
        s = json.loads(f.read_text())
        age = int(time.time() - f.stat().st_mtime)
        out.append(f"## {f.name} (reported {age}s ago; if you just started a probe that is still "
                   f"running, wait for it and call again)\nhostInfo={json.dumps(s.get('hostInfo'))}\norigin={s.get('origin')}\nUA={s.get('userAgent')}")
        out.append("observed CSP:\n" + ("\n".join(s.get("observedPolicies") or []) or "(none)"))
        for r in s.get("results", []):
            out.append(f"{r['status'].upper():4} [{r['group']}] {r['id']}: {r['detail']}")
        for r in (s.get("nestedFrame") or {}).get("results", []):
            out.append(f"{r['status'].upper():4} [nested/{r['group']}] {r['id']}: {r['detail']}")
    return "\n".join(out)


@mcp.resource(VIEW_URI, mime_type="text/html;profile=mcp-app", meta={"ui": {"csp": VIEW_CSP}})
def view() -> str:
    """The CSP probe view."""
    return build_view_html()


@mcp.custom_route("/static/{path:path}", methods=["GET"])
async def static_files(request: Request) -> Response:
    path = request.path_params["path"]
    if path == "frame.html":
        return HTMLResponse(build_frame_html(), headers={"Content-Security-Policy": FRAME_CSP})
    if path == "add.wasm":
        return Response(WASM_ADD, media_type="application/wasm")
    target = (STATIC / path).resolve()
    if not target.is_relative_to(STATIC.resolve()) or not target.is_file():
        return Response("not found", status_code=404)
    media = "text/javascript" if target.suffix == ".js" else None
    return FileResponse(target, media_type=media)


def http_app():
    app = mcp.streamable_http_app()
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
                       expose_headers=["mcp-session-id"])
    return app


if __name__ == "__main__":
    print(f"[probe] PUBLIC_URL={PUBLIC_URL}  (static assets + nested frame are served from here)", file=sys.stderr)
    if "--stdio" in sys.argv:
        # Static assets still need an HTTP origin; serve them in a background thread.
        threading.Thread(target=lambda: uvicorn.run(http_app(), host=HOST, port=PORT, log_level="warning"),
                         daemon=True).start()
        mcp.run(transport="stdio")
    else:
        print(f"[probe] MCP endpoint: http://{HOST}:{PORT}/mcp", file=sys.stderr)
        uvicorn.run(http_app(), host=HOST, port=PORT)
