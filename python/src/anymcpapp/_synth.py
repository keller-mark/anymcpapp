"""Widget classes for the Python server from non-Python sources.

``anymcpapp serve`` accepts the same widget specs as ``npx anymcpapp``: anymcpapp manifests
(local or by URL, single or index), AFM files, ESM URLs and ``npm:`` specifiers. Each becomes an
``anywidget.AnyWidget`` subclass whose sync traits come from the manifest's ``inputSchema`` and
``initialState``. Served by the Python server, such a widget keeps its state server-side, so the
model can read and change it with ``anymcpapp_get_state`` / ``anymcpapp_set_state`` on any host.
"""

from __future__ import annotations

import json
import re
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urljoin

import anywidget
import traitlets

from ._widget import is_href


@dataclass
class SynthWidget:
    cls: type[anywidget.AnyWidget]
    name: str
    description: str | None = None
    csp: dict[str, list[str]] = field(default_factory=dict)
    model_context: bool = True


def resolve_npm(ref: str) -> str:
    return f"https://cdn.jsdelivr.net/npm/{ref[4:]}" if ref.startswith("npm:") else ref


def tool_name(ref: str) -> str:
    base = re.sub(r"[?#].*$", "", ref).rstrip("/").rsplit("/", 1)[-1]
    base = re.sub(r"\.widget\.json$|\.json$|\.m?js$", "", base)
    return re.sub(r"[^A-Za-z0-9_-]+", "_", base)[:64] or "widget"


def _trait(schema: dict[str, Any], default: Any, has_default: bool) -> traitlets.TraitType:
    kw: dict[str, Any] = {"help": schema.get("description") or ""}
    if isinstance(schema.get("enum"), list) and schema["enum"]:
        values = schema["enum"]
        return traitlets.Enum(values, default_value=default if has_default else values[0], **kw)
    t = schema.get("type")
    simple = {"integer": traitlets.Int, "number": traitlets.Float, "string": traitlets.Unicode, "boolean": traitlets.Bool,
              "array": traitlets.List, "object": traitlets.Dict}
    if isinstance(t, str) and t in simple:
        cls = simple[t]
        if has_default:
            return cls(default_value=default, allow_none=default is None, **kw)
        return cls(**kw)
    return traitlets.Any(default_value=default if has_default else None, **kw)


def widget_from_manifest(m: dict[str, Any], resolve: Any, where: str) -> SynthWidget:
    """``resolve(ref)`` turns an esm/css reference into ESM/CSS text or an absolute URL."""
    if not isinstance(m, dict) or not m.get("esm"):
        raise ValueError(f'{where}: "esm" is required')
    name = m.get("name") or tool_name(where)
    attrs: dict[str, Any] = {"_esm": resolve(m["esm"]), "__doc__": m.get("description")}
    if m.get("css"):
        attrs["_css"] = resolve(m["css"])
    props: dict[str, dict[str, Any]] = (m.get("inputSchema") or {}).get("properties") or {}
    for key, schema in props.items():
        attrs[key] = _trait(schema or {}, (schema or {}).get("default"), "default" in (schema or {})).tag(sync=True)
    for key, value in (m.get("initialState") or {}).items():
        if key in props:
            continue
        attrs[key] = traitlets.Any(default_value=value).tag(sync=True)
    cls = type(re.sub(r"\W", "_", name).title().replace("_", "") or "Widget", (anywidget.AnyWidget,), attrs)
    return SynthWidget(cls=cls, name=name, description=m.get("description"), csp=m.get("csp") or {},
                       model_context=m.get("modelContext", True) is not False)


def _entries(data: Any) -> list[Any]:
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("widgets"), list):
        return data["widgets"]
    return [data]


def load_manifest_file(path: str | Path) -> list[SynthWidget]:
    path = Path(path).resolve()
    data = json.loads(path.read_text())
    out: list[SynthWidget] = []

    def resolve(ref: str) -> str:
        ref = resolve_npm(ref)
        return ref if is_href(ref) else (path.parent / ref).read_text()

    for entry in _entries(data):
        if isinstance(entry, str):
            out += load_manifest_file(path.parent / entry)
        else:
            out.append(widget_from_manifest(entry, resolve, str(path)))
    return out


def load_manifest_url(url: str) -> list[SynthWidget]:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "application/json"}), timeout=30) as r:
            data = json.loads(r.read())
    except Exception as e:  # noqa: BLE001
        raise ValueError(f"could not fetch {url}: {e}") from e
    out: list[SynthWidget] = []
    for entry in _entries(data):
        if isinstance(entry, str):
            out += load_manifest_url(urljoin(url, resolve_npm(entry)))
        else:
            # Kept as URLs: the view imports them from the static host (like `npx anymcpapp <url>`).
            out.append(widget_from_manifest(entry, lambda ref: urljoin(url, resolve_npm(ref)), url))
    return out


def load_spec(spec: str) -> list[SynthWidget]:
    """A non-Python widget spec: manifest/index (path or URL), directory, AFM file, ESM URL, npm: specifier."""
    ref = resolve_npm(spec)
    if is_href(ref):
        if re.sub(r"[?#].*$", "", ref).endswith(".json"):
            return load_manifest_url(ref)
        return [widget_from_manifest({"esm": ref}, lambda r: r, ref)]
    p = Path(spec)
    if p.is_dir():
        found = sorted(p.glob("*.widget.json"))
        if not found:
            raise ValueError(f"no *.widget.json manifests in {spec}")
        return [w for f in found for w in load_manifest_file(f)]
    if not p.is_file():
        raise ValueError(f"file not found: {spec}")
    if p.suffix == ".json":
        return load_manifest_file(p)
    return [widget_from_manifest({"esm": p.name}, lambda r: (p.parent / r).read_text(), str(p))]
