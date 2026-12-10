"""AnyMcpApp: serve anywidget classes as MCP Apps.

Each registered widget class becomes:

- a model-visible tool (``counter`` for ``class Counter``) whose parameters are the widget's
  public sync traits; calling it creates a widget instance on the server and renders it;
- a UI resource ``ui://anymcpapp/<name>.html`` (the generic anymcpapp runtime, plus a CSP
  that allows the widget's CDN imports).

Shared tools:

- ``anymcpapp_comm`` (app-only): carries ``model.save_changes()`` / ``model.send()`` /
  ``experimental.invoke()`` from the view to the server-side widget instance, and returns what
  the widget sent back;
- ``anymcpapp_get_state`` (model-visible): read an instance's current state.

With ``push=True``, views hold a WebSocket to this process (``/anymcpapp/push/<channel>``) and
sync when ``anymcpapp_set_state`` rings it, instead of polling. The socket is only a doorbell:
the server sends ``"sync"`` and answers ``"ping"`` with ``"pong"``; the change itself is fetched
over ``anymcpapp_comm`` as before.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import inspect
import json
import re
import secrets
import socket
import sys
import threading
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from importlib import resources
from typing import Any
from urllib.parse import urlparse

import anywidget
from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import CallToolResult, TextContent
from starlette.middleware.cors import CORSMiddleware
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from ._comm import CaptureComm, deliver, encode_state, filter_messages, reconcile
from ._describe import result_text, tool_description_suffix
from ._protocol import COMM_TOOL, GET_STATE_TOOL, PROTOCOL_VERSION, RESULT_KEY, SET_STATE_TOOL, SYNC_INTERVAL_MS
from ._widget import (
    WidgetSpec,
    asset,
    class_csp,
    content_hash,
    import_origins,
    input_schema,
    is_href,
    merge_csp,
    origin_of,
)

RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"

PUSH_PREFIX = "/anymcpapp/push/"
_PUSH_CHANNEL = re.compile(r"[0-9a-f]{32}")

#: CDNs commonly imported by hand-written AFM modules. Declared in every widget's CSP by default.
DEFAULT_CDNS = ("https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com")

_HTML = """<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>{title}</title>
<style>
  html, body {{ margin: 0; padding: 0; background: transparent; }}
  .anymcpapp-error {{ margin: 8px; padding: 8px; font: 12px/1.4 ui-monospace, monospace; white-space: pre-wrap; color: #b42318; }}
</style>
</head>
<body>
<div id="anymcpapp-root"></div>
<script type="module">{runtime}</script>
</body>
</html>
"""


def _snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def _runtime_js() -> str:
    try:
        return resources.files("anymcpapp").joinpath("static/anymcpapp.js").read_text()
    except FileNotFoundError as e:  # pragma: no cover - only when the JS bundle was not built
        raise RuntimeError("anymcpapp view runtime not found; build it with `pnpm run build` in js/") from e


@dataclass
class _Instance:
    spec: WidgetSpec
    widget: anywidget.AnyWidget
    capture: CaptureComm
    #: Messages for the view caused outside it (the model calling anymcpapp_set_state); sent on its next comm/sync.
    pending: list = field(default_factory=list)


class _InstanceStore:
    """LRU of live widget instances. Evicted instances are closed (ipywidgets keeps strong refs)."""

    def __init__(self, max_size: int) -> None:
        self._items: OrderedDict[str, _Instance] = OrderedDict()
        self._max = max_size

    def put(self, key: str, inst: _Instance) -> None:
        self._items[key] = inst
        self._items.move_to_end(key)
        while len(self._items) > self._max:
            _, old = self._items.popitem(last=False)
            try:
                old.widget.close()
            except Exception:  # noqa: BLE001
                pass

    def get(self, key: str) -> _Instance | None:
        inst = self._items.get(key)
        if inst is not None:
            self._items.move_to_end(key)
        return inst

    def __len__(self) -> int:
        return len(self._items)


def _describe(state: dict[str, Any]) -> dict[str, Any]:
    """JSON-safe summary of a widget state for the model (binary values elided)."""

    def walk(v: Any) -> Any:
        if isinstance(v, (bytes, bytearray, memoryview)):
            return f"<{len(bytes(v))} bytes>"
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [walk(x) for x in v]
        return v

    return walk(state)


def _truncate(text: str, limit: int = 4000) -> str:
    return text if len(text) <= limit else text[:limit] + "… (truncated)"


class AnyMcpApp:
    """An MCP server that renders anywidget classes as MCP Apps.

    Parameters
    ----------
    name:
        Server name shown to MCP clients.
    public_url:
        The URL browsers use to reach this server (e.g. a tunnel or deployment URL). When set,
        widget ESM/CSS is served from ``<public_url>/anymcpapp/assets/`` (cacheable, keeps tool
        results small) and the origin is added to each widget's CSP. When unset, ESM/CSS is sent
        inline in the tool result.
    host, port:
        Where the HTTP server listens.
    cdn_domains:
        Origins declared in every widget's CSP (``resourceDomains`` and ``connectDomains``).
    max_instances:
        Live widget instances kept in memory (least recently used are closed first).
    sync_interval_ms:
        How often a displayed view polls for state the model changed with ``anymcpapp_set_state``
        (backing off to 30 s while idle). 0 disables polling; the view then picks up such changes
        on its next interaction. With ``push``, views poll only while their socket is down.
    push:
        Views hold a WebSocket to this process and sync when ``anymcpapp_set_state`` changes their
        widget, instead of polling. The sockets are served at ``public_url`` when it is set, and
        otherwise by a listener of their own on ``host`` at a free port (bound here, so the CSP can
        name it; served once :meth:`run` starts), for stdio and HTTP alike.
    """

    def __init__(
        self,
        name: str = "anymcpapp",
        *,
        public_url: str | None = None,
        host: str = "127.0.0.1",
        port: int = 3001,
        cdn_domains: tuple[str, ...] | list[str] = DEFAULT_CDNS,
        max_instances: int = 512,
        instructions: str | None = None,
        allowed_origins: list[str] | None = None,
        sync_interval_ms: int = SYNC_INTERVAL_MS,
        push: bool = False,
    ) -> None:
        self.sync_interval_ms = sync_interval_ms
        self._schemas: dict[str, dict[str, Any]] = {}
        self.public_url = public_url.rstrip("/") if public_url else None
        self.cdn_domains = list(cdn_domains)
        self.host, self.port = host, port
        self._specs: dict[str, WidgetSpec] = {}
        self._instances = _InstanceStore(max_instances)
        self._assets: dict[str, tuple[str, str]] = {}  # filename -> (media type, text)

        # Push: channel -> the sockets (with their event loop) of the views showing that instance.
        self.push = push
        self._push_sockets: dict[str, set[tuple[WebSocket, asyncio.AbstractEventLoop]]] = {}
        self._push_lock = threading.Lock()
        self._push_key = secrets.token_bytes(32)  # channels can't be derived from instance ids
        self._push_listener: socket.socket | None = None
        self._push_base: str | None = None
        if push:
            if self.public_url:
                self._push_base = self.public_url
            else:
                bind_host = "127.0.0.1" if host in ("0.0.0.0", "") else "::1" if host == "::" else host
                family = socket.AF_INET6 if ":" in bind_host else socket.AF_INET
                self._push_listener = socket.socket(family, socket.SOCK_STREAM)
                self._push_listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                self._push_listener.bind((bind_host, 0))
                port_ = self._push_listener.getsockname()[1]
                self._push_base = f"http://{f'[{bind_host}]' if family == socket.AF_INET6 else bind_host}:{port_}"

        local_hosts = ["127.0.0.1:*", "localhost:*", "[::1]:*"]
        local_origins = ["http://127.0.0.1:*", "http://localhost:*", "http://[::1]:*"]
        if self.public_url:
            local_hosts.append(urlparse(self.public_url).netloc)
            local_origins.append(self.public_url)
        security = TransportSecuritySettings(
            enable_dns_rebinding_protection=host in ("127.0.0.1", "localhost", "::1"),
            allowed_hosts=local_hosts,
            allowed_origins=local_origins + list(allowed_origins or []),
        )
        self.mcp = FastMCP(
            name,
            instructions=instructions,
            host=host,
            port=port,
            stateless_http=True,
            transport_security=security,
        )
        self._register_shared_tools()
        self.mcp.custom_route("/anymcpapp/assets/{filename}", methods=["GET"])(self._serve_asset)

    # ------------------------------------------------------------------ registration

    def add_widget(
        self,
        cls: type[anywidget.AnyWidget],
        *,
        name: str | None = None,
        description: str | None = None,
        model_context: bool = True,
        csp: dict[str, list[str]] | None = None,
    ) -> WidgetSpec:
        """Expose an ``anywidget.AnyWidget`` subclass as an MCP App tool.

        Parameters
        ----------
        name:
            Tool name (default: the class name in snake_case).
        description:
            Tool description for the model (default: the class docstring).
        model_context:
            Mirror the widget's state into the model's context as the user interacts with it.
        csp:
            Extra CSP domains: ``{"resourceDomains": [...], "connectDomains": [...]}``, added to
            those the class declares in its ``_csp`` attribute.
        """
        if not (isinstance(cls, type) and issubclass(cls, anywidget.AnyWidget)):
            raise TypeError(f"{cls!r} is not an anywidget.AnyWidget subclass")
        tool_name = name or _snake(cls.__name__)
        if tool_name in self._specs or tool_name in (COMM_TOOL, GET_STATE_TOOL, SET_STATE_TOOL):
            raise ValueError(f"a tool named {tool_name!r} is already registered")
        doc = description or inspect.getdoc(cls) or f"Display the {cls.__name__} widget."
        spec = WidgetSpec(cls=cls, name=tool_name, description=doc, model_context=model_context, csp=merge_csp(class_csp(cls), csp))
        self._specs[tool_name] = spec
        self._schemas[tool_name] = input_schema(spec)
        uri = f"ui://anymcpapp/{tool_name}.html"

        def render_widget(**kwargs: Any) -> CallToolResult:
            return self._create_instance(spec, {k: v for k, v in kwargs.items() if v is not None})

        render_widget.__signature__ = inspect.Signature(spec.tool_parameters(), return_annotation=CallToolResult)  # type: ignore[attr-defined]
        render_widget.__name__ = tool_name
        self.mcp.add_tool(
            render_widget,
            name=tool_name,
            description=f"{doc}\n\n"
            + tool_description_suffix(tool_name, self._schemas[tool_name], backend=True, model_context=model_context),
            meta={"ui": {"resourceUri": uri}, "ui/resourceUri": uri},
            structured_output=False,
        )

        def read_view() -> str:
            return _HTML.format(title=tool_name, runtime=_runtime_js().replace("</script", "<\\/script"))

        self.mcp.resource(
            uri,
            name=f"{tool_name} view",
            mime_type=RESOURCE_MIME_TYPE,
            meta={"ui": {"csp": self._csp_for(spec)}},
        )(read_view)
        return spec

    def _csp_for(self, spec: WidgetSpec) -> dict[str, list[str]]:
        domains = set(self.cdn_domains)
        if self.public_url:
            domains.add(origin_of(self.public_url))
        connect_only = {origin_of(self._push_ws_base())} if self._push_base else set()
        for key in ("_esm", "_css"):
            value = str(getattr(spec.cls, key, "") or "")
            if is_href(value):
                domains.add(origin_of(value))
            elif key == "_esm":
                domains |= import_origins(value)
        resource = sorted(domains | set(spec.csp.get("resourceDomains", [])))
        connect = sorted(domains | connect_only | set(spec.csp.get("connectDomains", [])))
        csp: dict[str, list[str]] = {"resourceDomains": resource, "connectDomains": connect}
        for extra in ("frameDomains", "baseUriDomains"):
            if spec.csp.get(extra):
                csp[extra] = sorted(spec.csp[extra])
        return csp

    # ------------------------------------------------------------------ tools

    def _register_shared_tools(self) -> None:
        def anymcpapp_comm(
            instance: str, message: dict[str, Any], restore: dict[str, Any] | None = None
        ) -> CallToolResult:
            """(Called by the widget view, not the model.) Deliver a widget comm message."""
            return self._handle_comm(instance, message, restore)

        self.mcp.add_tool(
            anymcpapp_comm,
            name=COMM_TOOL,
            meta={"ui": {"visibility": ["app"]}},
            structured_output=False,
        )

        def anymcpapp_get_state(instance: str) -> str:
            inst = self._instance_or_error(instance)
            state = _describe(inst.widget.get_state(key=inst.spec.state_keys))
            return json.dumps({"widget": inst.spec.name, "instance": instance, "state": state})

        self.mcp.add_tool(
            anymcpapp_get_state,
            name=GET_STATE_TOOL,
            description=(
                "Read the current state of a widget displayed to the user, including the user's changes. "
                "`instance` is the id from the widget tool's result. Each widget tool's description lists its state keys."
            ),
        )

        def anymcpapp_set_state(instance: str, state: dict[str, Any]) -> str:
            return self._set_state(instance, state)

        self.mcp.add_tool(
            anymcpapp_set_state,
            name=SET_STATE_TOOL,
            description=(
                "Change the state of a widget displayed to the user. `instance` is the id from the widget tool's "
                "result. `state` holds only the keys to change (each widget tool's description lists its keys and "
                "types). The widget's Python validators and observers run, the displayed widget updates within a "
                "few seconds, and the resulting state is returned (validators may adjust values)."
            ),
        )

    def _instance_or_error(self, instance_id: str) -> _Instance:
        inst = self._instances.get(instance_id)
        if inst is None:
            raise ToolError(
                f"unknown widget instance {instance_id!r} (it may have expired; it comes back when the user "
                "interacts with the widget, or display a new one)"
            )
        return inst

    def _set_state(self, instance_id: str, state: dict[str, Any]) -> str:
        inst = self._instance_or_error(instance_id)
        settable = self._schemas[inst.spec.name]["properties"]
        if not state:
            raise ToolError("pass at least one state key to change")
        unknown = [k for k in state if k not in settable]
        if unknown:
            raise ToolError(f"cannot set {unknown} on {inst.spec.name} (settable keys: {list(settable)})")
        keys = set(inst.spec.state_keys)
        try:
            with inst.widget.hold_sync():
                for k, v in state.items():
                    setattr(inst.widget, k, v)
        except Exception as e:  # traitlets validation errors, errors raised by observers
            raise ToolError(f"could not set {inst.spec.name} state: {e}") from e
        finally:
            # Whatever did change (validators, observers, partial updates) goes to the view.
            inst.pending.extend(filter_messages(inst.capture.drain(), keys))
            if inst.pending:
                self._push_notify(instance_id)
        current = _describe(inst.widget.get_state(key=inst.spec.state_keys))
        return json.dumps({"widget": inst.spec.name, "instance": instance_id, "state": current})

    def _create_instance(self, spec: WidgetSpec, traits: dict[str, Any]) -> CallToolResult:
        try:
            widget, capture = spec.create(**traits)
        except Exception as e:  # traitlets validation errors etc.
            raise ToolError(f"could not create {spec.name}: {e}") from e
        instance_id = uuid.uuid4().hex
        self._instances.put(instance_id, _Instance(spec, widget, capture))

        state, buffer_paths, buffers = encode_state(widget.get_state(key=spec.state_keys))
        payload = {
            "version": PROTOCOL_VERSION,
            "widget": spec.name,
            "instance": instance_id,
            "esm": self._source(str(widget._esm), "js"),
            "css": self._source(str(getattr(widget, "_css", "") or ""), "css"),
            "state": state,
            "buffer_paths": buffer_paths,
            "buffers": buffers,
            "model_context": spec.model_context,
            "backend": True,
            "state_schema": self._schemas[spec.name],
            "sync_interval_ms": self.sync_interval_ms,
        }
        if self._push_base:
            payload["push_url"] = f"{self._push_ws_base()}{PUSH_PREFIX}{self._push_channel(instance_id)}"
        summary = _truncate(json.dumps(_describe(widget.get_state(key=spec.state_keys)), default=str))
        text = result_text(spec.name, instance_id, summary, backend=True)
        return CallToolResult(content=[TextContent(type="text", text=text)], structuredContent={RESULT_KEY: payload})

    def _handle_comm(self, instance_id: str, message: dict[str, Any], restore: dict[str, Any] | None) -> CallToolResult:
        inst = self._instances.get(instance_id)
        if inst is None and restore:
            spec = self._specs.get(restore.get("widget", ""))
            if spec is None:
                raise ToolError(f"cannot restore unknown widget {restore.get('widget')!r}")
            widget, capture = spec.create()
            inst = _Instance(spec, widget, capture)
            self._instances.put(instance_id, inst)
            deliver(
                widget,
                capture,
                {"method": "update", "state": restore.get("state", {}), "buffer_paths": restore.get("buffer_paths", [])},
                restore.get("buffers", []),
            )
            capture.drain()
        if inst is None:
            return CallToolResult(content=[], structuredContent={"messages": [], "unknown_instance": True})

        data = message.get("data") or {}
        if data.get("method") not in ("update", "custom", "sync"):
            raise ToolError(f"unsupported comm method {data.get('method')!r}")
        # Changes made outside the view (anymcpapp_set_state) go first, so the view's own update
        # (if any) is applied on top of them, as it was on the Python side.
        pending, inst.pending = inst.pending, []
        if data["method"] == "sync":
            if data.get("full") is True:
                # A view that just mounted, maybe from a replayed (stale) tool result: send everything.
                state, buffer_paths, buffers = encode_state(inst.widget.get_state(key=inst.spec.state_keys))
                full = {"data": {"method": "update", "state": state, "buffer_paths": buffer_paths}, "buffers": buffers}
                pending = [*pending, full]
            return CallToolResult(content=[], structuredContent={"messages": pending})
        try:
            out = deliver(inst.widget, inst.capture, data, message.get("buffers") or [])
        except Exception as e:  # errors raised by user observers / command handlers
            raise ToolError(f"{inst.spec.name} raised {type(e).__name__}: {e}") from e
        if data["method"] == "update":
            out = reconcile(inst.widget, data.get("state") or {}, out)
        messages = pending + filter_messages(out, set(inst.spec.state_keys))
        return CallToolResult(content=[], structuredContent={"messages": messages})

    # ------------------------------------------------------------------ push

    def _push_ws_base(self) -> str:
        assert self._push_base
        return re.sub(r"^http", "ws", self._push_base)

    def _push_channel(self, instance_id: str) -> str:
        return hmac.new(self._push_key, instance_id.encode(), hashlib.sha256).hexdigest()[:32]

    def _push_notify(self, instance_id: str) -> None:
        """Ring the sockets of the views showing an instance (best effort: a view that misses it polls)."""
        if not self.push:
            return
        with self._push_lock:
            targets = list(self._push_sockets.get(self._push_channel(instance_id), ()))
        for ws, loop in targets:
            # The socket may live on another thread's event loop (stdio: the listener's thread).
            fut = asyncio.run_coroutine_threadsafe(ws.send_text("sync"), loop)
            fut.add_done_callback(lambda f: f.exception())  # retrieve, so a closed socket isn't logged

    async def _push_socket(self, ws: WebSocket) -> None:
        channel = ws.path_params.get("channel", "")
        host = (ws.headers.get("host") or "").lower()
        allowed = {"127.0.0.1", "localhost", "[::1]"}
        if self.public_url:
            allowed.add((urlparse(self.public_url).hostname or "").lower())
        if not _PUSH_CHANNEL.fullmatch(channel) or re.sub(r":\d+$", "", host) not in allowed:
            await ws.close(code=1008)  # before accept: answered with HTTP 403
            return
        await ws.accept()
        entry = (ws, asyncio.get_running_loop())
        with self._push_lock:
            self._push_sockets.setdefault(channel, set()).add(entry)
        try:
            while True:
                if await ws.receive_text() == "ping":
                    await ws.send_text("pong")
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            with self._push_lock:
                subs = self._push_sockets.get(channel)
                if subs is not None:
                    subs.discard(entry)
                    if not subs:
                        del self._push_sockets[channel]

    def push_app(self) -> Starlette:
        """A Starlette app serving only the push sockets (what the push listener runs)."""
        return Starlette(routes=[WebSocketRoute(PUSH_PREFIX + "{channel}", self._push_socket)])

    def _start_push_listener(self) -> None:
        """Serve the push sockets on the listener bound in __init__, from a daemon thread."""
        import uvicorn

        listener = self._push_listener
        if listener is None:
            return
        self._push_listener = None
        listener.listen(64)
        server = uvicorn.Server(uvicorn.Config(self.push_app(), log_level="warning", lifespan="off"))
        threading.Thread(target=lambda: server.run(sockets=[listener]), daemon=True, name="anymcpapp-push").start()
        print(f"[anymcpapp] push sockets: {self._push_ws_base()}{PUSH_PREFIX}", file=sys.stderr)

    # ------------------------------------------------------------------ assets

    def _source(self, value: str, ext: str) -> dict[str, str] | None:
        url, text = asset(value)
        if url:
            return {"url": url}
        if text is None:
            return None
        if not self.public_url:
            return {"text": text}
        filename = f"{content_hash(text)}.{ext}"
        self._assets[filename] = ("text/javascript" if ext == "js" else "text/css", text)
        return {"url": f"{self.public_url}/anymcpapp/assets/{filename}"}

    async def _serve_asset(self, request: Request) -> Response:
        found = self._assets.get(request.path_params["filename"])
        if found is None:
            return Response("not found", status_code=404)
        media_type, text = found
        return Response(text, media_type=media_type, headers={"Cache-Control": "public, max-age=31536000, immutable"})

    # ------------------------------------------------------------------ running

    def streamable_http_app(self):
        """The Starlette app (MCP endpoint at /mcp + asset routes), with CORS for sandboxed views."""
        app = self.mcp.streamable_http_app()
        if self.push:
            app.router.routes.append(WebSocketRoute(PUSH_PREFIX + "{channel}", self._push_socket))
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_methods=["*"],
            allow_headers=["*"],
            expose_headers=["mcp-session-id"],
        )
        return app

    def run(self, transport: str = "http") -> None:
        """Run the server: ``"http"`` (streamable HTTP at /mcp) or ``"stdio"``."""
        import uvicorn

        if transport in ("stdio", "http"):
            self._start_push_listener()
        if transport == "stdio":
            if self.public_url:
                # Assets are fetched by the browser over HTTP even when MCP runs over stdio.
                threading.Thread(
                    target=lambda: uvicorn.run(self.streamable_http_app(), host=self.host, port=self.port, log_level="warning"),
                    daemon=True,
                ).start()
            self.mcp.run(transport="stdio")
        elif transport == "http":
            print(f"[anymcpapp] MCP endpoint: http://{self.host}:{self.port}/mcp", file=sys.stderr)
            if self.public_url:
                print(f"[anymcpapp] public URL: {self.public_url}/mcp", file=sys.stderr)
            uvicorn.run(self.streamable_http_app(), host=self.host, port=self.port)
        else:
            raise ValueError(f"unknown transport {transport!r} (use 'http' or 'stdio')")


def serve(*widgets: type[anywidget.AnyWidget], transport: str = "http", **kwargs: Any) -> None:
    """Shortcut: ``serve(Counter, public_url=...)`` registers the widgets and runs the server."""
    app = AnyMcpApp(**kwargs)
    for cls in widgets:
        app.add_widget(cls)
    app.run(transport)
