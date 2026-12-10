"""Registration of anywidget classes: tool schema, state keys, ESM/CSS, CSP domains."""

from __future__ import annotations

import enum
import hashlib
import json
import inspect
import re
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal, Optional
from urllib.parse import urlparse

import anywidget
import traitlets
from pydantic import Field, TypeAdapter

from ._comm import CaptureComm

#: Sync traits every AnyWidget has (ipywidgets DOMWidget plumbing + anywidget internals).
BASE_KEYS = frozenset(anywidget.AnyWidget.class_trait_names(sync=True)) | {"_esm", "_css", "_anywidget_id"}

_IMPORT_ORIGIN = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*)["'](https?://[^/"'\s]+)""")


def is_href(value: str) -> bool:
    return value.startswith(("http://", "https://"))


def origin_of(url: str) -> str:
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}"


def merge_csp(*parts: dict[str, list[str]] | None) -> dict[str, list[str]]:
    """Union of CSP domain dicts (``{"connectDomains": [...], ...}``), each list sorted and de-duplicated."""
    out: dict[str, set[str]] = {}
    for part in parts:
        for key, domains in (part or {}).items():
            out.setdefault(key, set()).update(domains or [])
    return {key: sorted(domains) for key, domains in out.items() if domains}


def class_csp(cls: type) -> dict[str, list[str]]:
    """CSP domains a widget class declares with a ``_csp`` class attribute (``{"connectDomains": [...]}``)."""
    return merge_csp(getattr(cls, "_csp", None) or {})


def import_origins(esm: str) -> set[str]:
    """Origins of absolute-URL imports in an ESM source (e.g. ``import * as d3 from "https://esm.sh/d3"``)."""
    return set(_IMPORT_ORIGIN.findall(esm))


def _python_type(trait: traitlets.TraitType) -> Any | None:
    """JSON-friendly Python type for a trait, or None if it should not be a tool parameter."""
    if isinstance(trait, (traitlets.Enum, traitlets.CaselessStrEnum)):
        values = tuple(v for v in trait.values or ())
        return Literal[values] if values else None  # type: ignore[valid-type]
    if isinstance(trait, traitlets.UseEnum):
        return Literal[tuple(m.name for m in trait.enum_class)] if issubclass(trait.enum_class, enum.Enum) else None  # type: ignore[valid-type]
    for cls, py in (
        (traitlets.Bool, bool),
        (traitlets.Int, int),
        (traitlets.Float, float),
        (traitlets.Unicode, str),
        (traitlets.List, list),
        (traitlets.Tuple, list),
        (traitlets.Dict, dict),
    ):
        if isinstance(trait, cls):
            return py
    if type(trait) is traitlets.Any:
        return Any
    return None


@dataclass
class WidgetSpec:
    cls: type[anywidget.AnyWidget]
    name: str
    description: str
    model_context: bool = True
    csp: dict[str, list[str]] = field(default_factory=dict)

    @property
    def state_keys(self) -> list[str]:
        """User-defined sync traits (what the front end's ``model`` exposes)."""
        return [k for k in self.cls.class_trait_names(sync=True) if k not in BASE_KEYS]

    def tool_parameters(self) -> list[inspect.Parameter]:
        """Optional keyword parameters for the public (non-underscore) traits."""
        params = []
        traits = self.cls.class_traits()
        for key in self.state_keys:
            if key.startswith("_") or not key.isidentifier():
                continue
            py = _python_type(traits[key])
            if py is None:
                continue
            default = traits[key].default()
            help_text = traits[key].help or ""
            desc = f"{help_text} (default: {default!r})".strip() if not callable(default) else help_text
            params.append(
                inspect.Parameter(
                    key,
                    inspect.Parameter.KEYWORD_ONLY,
                    default=None,
                    annotation=Annotated[Optional[py], Field(description=desc or None)],  # noqa: UP045
                )
            )
        return params

    def create(self, **traits: Any) -> tuple[anywidget.AnyWidget, CaptureComm]:
        capture = CaptureComm()
        widget = self.cls(comm=capture, **traits)
        capture.drain()  # anything sent during __init__ is already reflected in get_state()
        return widget, capture


def asset(value: str | None) -> tuple[str | None, str | None]:
    """(url, text) for an ``_esm``/``_css`` value."""
    if not value:
        return None, None
    return (value, None) if is_href(value) else (None, value)


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _json_default(value: Any) -> tuple[bool, Any]:
    try:
        json.dumps(value)
        return True, value
    except TypeError:
        return False, None


def input_schema(spec: WidgetSpec) -> dict[str, Any]:
    """JSON Schema of the public, JSON-typed sync traits: the tool arguments and the state the model may set."""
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
