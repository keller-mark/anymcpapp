"""Export an anywidget class for the frontend-only server (``npx anymcpapp``).

Writes ``<name>.js`` (+ ``<name>.css``) and ``<name>.widget.json`` (tool description, a JSON
Schema built from the public sync traits, the remaining default state, CSP extras). Python-side
behaviour (validators, observers, ``@command``) cannot be exported; it is reported as warnings.
"""

from __future__ import annotations

import inspect
import json
from pathlib import Path
from typing import Any

import anywidget
import traitlets
from pydantic import TypeAdapter

from ._comm import encode_state
from ._widget import WidgetSpec, _python_type, is_href


def python_behaviour(cls: type[anywidget.AnyWidget]) -> list[str]:
    """Names of validators, observers and commands defined on the widget class (lost when exported)."""
    found: list[str] = []
    for klass in cls.__mro__:
        if klass is anywidget.AnyWidget or not issubclass(klass, anywidget.AnyWidget):
            continue
        for name, value in vars(klass).items():
            if isinstance(value, traitlets.traitlets.ValidateHandler):
                found.append(f"@validate {name}")
            elif isinstance(value, traitlets.traitlets.ObserveHandler):
                found.append(f"@observe {name}")
            elif callable(value) and getattr(value, "_anywidget_command", False):
                found.append(f"@command {name}")
    for name in ("_handle_custom_msg",):
        if any(name in vars(k) for k in cls.__mro__ if k is not anywidget.AnyWidget and issubclass(k, anywidget.AnyWidget)):
            found.append(f"custom message handler {name}")
    return found


def _json_default(value: Any) -> tuple[bool, Any]:
    try:
        json.dumps(value)
        return True, value
    except TypeError:
        return False, None


def input_schema(spec: WidgetSpec) -> dict[str, Any]:
    traits = spec.cls.class_traits()
    props: dict[str, Any] = {}
    for p in spec.tool_parameters():
        trait = traits[p.name]
        schema = TypeAdapter(_python_type(trait)).json_schema()
        if trait.help:
            schema["description"] = trait.help
        ok, default = _json_default(trait.default())
        if ok:
            schema["default"] = default
        props[p.name] = schema
    return {"type": "object", "properties": props, "additionalProperties": False}


def export_widget(cls: type[anywidget.AnyWidget], out_dir: str | Path, *, name: str | None = None) -> tuple[Path, list[str]]:
    """Write the frontend-only files for ``cls`` into ``out_dir``; return (manifest path, warnings)."""
    from .server import _snake

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    tool = name or _snake(cls.__name__)
    spec = WidgetSpec(cls=cls, name=tool, description=inspect.getdoc(cls) or f"Display the {cls.__name__} widget.")
    warnings = [f"{b} will not run (frontend-only)" for b in python_behaviour(cls)]

    widget, _ = spec.create()
    try:
        state, buffer_paths, _ = encode_state(widget.get_state(key=spec.state_keys))
        esm = str(widget._esm)
        css = str(getattr(widget, "_css", "") or "")
    finally:
        widget.close()
    if buffer_paths:
        warnings.append(f"binary traits {[p[0] for p in buffer_paths]} are not exported")

    schema = input_schema(spec)
    initial_state = {k: v for k, v in state.items() if k not in schema["properties"]}

    manifest: dict[str, Any] = {"name": tool, "description": spec.description}
    if is_href(esm):
        manifest["esm"] = esm
    else:
        (out / f"{tool}.js").write_text(esm)
        manifest["esm"] = f"./{tool}.js"
    if css:
        if is_href(css):
            manifest["css"] = css
        else:
            (out / f"{tool}.css").write_text(css)
            manifest["css"] = f"./{tool}.css"
    manifest["inputSchema"] = schema
    if initial_state:
        manifest["initialState"] = initial_state

    path = out / f"{tool}.widget.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    return path, warnings
