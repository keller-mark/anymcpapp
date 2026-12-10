"""The ``anymcpapp_fetch`` command for the Python server: the same message format, results and
budget as the npx server's ``fetchProxy()`` (``js/src/server/proxy.ts``), so the view's code is
the same with either server.

    msg      = {"requests": [{"url": str, "offset"?: int, "length"?: int, "suffixLength"?: int}]}
    response = {"results": [{"status": int, "error"?: str, "retry"?: True}]}, one buffer per result

GET only, with no headers but ``Range``. URLs must be https on hosts that resolve to public
addresses (checked on every redirect).
"""

from __future__ import annotations

import ipaddress
import socket
import threading
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

FETCH_COMMAND = "anymcpapp_fetch"
MAX_BATCH = 256
MAX_REQUESTS = 64
MAX_BYTES = 8 * 1024 * 1024
MAX_REDIRECTS = 3
TIMEOUT_S = 20


def public_https_url(url: str) -> bool:
    """https, no userinfo, and every address the host resolves to is global."""
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https" or not p.hostname or p.username or p.password:
        return False
    try:
        infos = socket.getaddrinfo(p.hostname, p.port or 443, proto=socket.IPPROTO_TCP)
    except OSError:
        return False
    return bool(infos) and all(ipaddress.ip_address(info[4][0].split("%")[0]).is_global for info in infos)


class _Budget:
    def __init__(self) -> None:
        self.requests = 0
        self.bytes = 0
        self._lock = threading.Lock()

    def take(self) -> bool:
        with self._lock:
            if self.requests >= MAX_REQUESTS:
                return False
            self.requests += 1
            return True


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # handled by _fetch_one
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def _range_header(r: dict[str, Any]) -> str | None:
    if r.get("suffixLength") is not None:
        return f"bytes=-{r['suffixLength']}"
    if r.get("offset") is not None or r.get("length") is not None:
        start = r.get("offset") or 0
        return f"bytes={start}-{start + r['length'] - 1}" if r.get("length") is not None else f"bytes={start}-"
    return None


def _slice_full(body: bytes, r: dict[str, Any]) -> bytes:
    """A server that ignored Range sent the whole body (200): cut the requested part out of it."""
    if r.get("suffixLength") is not None:
        return body[max(0, len(body) - r["suffixLength"]):]
    start = r.get("offset") or 0
    return body[start:start + r["length"]] if r.get("length") is not None else body[start:]


def _valid_range(r: dict[str, Any]) -> bool:
    return all(r.get(k) is None or (isinstance(r[k], int) and not isinstance(r[k], bool) and r[k] >= 0)
               for k in ("offset", "length", "suffixLength"))


def _fetch_one(r: Any, budget: _Budget) -> tuple[dict[str, Any], bytes]:
    if not isinstance(r, dict) or not isinstance(r.get("url"), str):
        return {"status": 0, "error": "missing url"}, b""
    if not _valid_range(r):
        return {"status": 0, "error": "invalid range"}, b""
    url, rng = r["url"], _range_header(r)
    for hop in range(MAX_REDIRECTS + 1):
        if not public_https_url(url):
            p = urllib.parse.urlsplit(url)
            return {"status": 0, "error": f"not allowed: {p.scheme}://{p.netloc}"}, b""
        if not budget.take():
            return {"status": 0, "retry": True}, b""
        req = urllib.request.Request(url, headers={"Range": rng} if rng else {})
        try:
            with _opener.open(req, timeout=TIMEOUT_S) as res:
                status, body = res.status, res.read(MAX_BYTES + 1)
        except urllib.error.HTTPError as e:
            location = e.headers.get("Location")
            if 300 <= e.code < 400 and location:
                if hop == MAX_REDIRECTS:
                    return {"status": e.code, "error": "too many redirects"}, b""
                url = urllib.parse.urljoin(url, location)
                continue
            return {"status": e.code}, b""
        except (OSError, ValueError) as e:
            return {"status": 0, "error": f"fetch failed: {e}"}, b""
        if rng and status == 200:
            body = _slice_full(body, r)
        if len(body) > MAX_BYTES:
            return {"status": 413, "error": f"larger than {MAX_BYTES} bytes"}, b""
        return {"status": status}, body
    return {"status": 0, "error": "too many redirects"}, b""


def fetch_command(msg: Any) -> tuple[dict[str, Any], list[bytes]]:
    requests = msg.get("requests") if isinstance(msg, dict) else None
    if not isinstance(requests, list):
        raise ValueError(f"{FETCH_COMMAND}: expected {{requests: [{{url, offset?, length?, suffixLength?}}]}}")
    if len(requests) > MAX_BATCH:
        raise ValueError(f"{FETCH_COMMAND}: at most {MAX_BATCH} requests per call")
    budget = _Budget()
    with ThreadPoolExecutor(max_workers=8) as pool:
        fetched = list(pool.map(lambda r: _fetch_one(r, budget), requests))
    results, buffers = [], []
    for result, body in fetched:
        # The first body that fits always goes through, so every request eventually succeeds.
        if body and budget.bytes > 0 and budget.bytes + len(body) > MAX_BYTES:
            result, body = {"status": 0, "retry": True}, b""
        budget.bytes += len(body)
        results.append(result)
        buffers.append(body)
    return {"results": results}, buffers
