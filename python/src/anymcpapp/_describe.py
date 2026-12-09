"""What the model is told about a widget's state and how to get/set it.

Mirror of js/src/describe.ts (same wording, so both servers and the view's app-provided tools
read alike). Keep the two in sync.
"""

from __future__ import annotations

import json
from typing import Any

from ._protocol import GET_STATE_TOOL, SET_STATE_TOOL


def app_tool_names(widget: str) -> tuple[str, str]:
    return f"{widget}_get_state", f"{widget}_set_state"


def _dumps(v: Any) -> str:
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


def _type_label(s: dict[str, Any]) -> str:
    if isinstance(s.get("enum"), list):
        return "one of " + ", ".join(_dumps(v) for v in s["enum"])
    if "const" in s:
        return f"always {_dumps(s['const'])}"
    alt = s.get("anyOf") or s.get("oneOf")
    if isinstance(alt, list):
        return " or ".join(_type_label(a) for a in alt)
    t = s.get("type")
    if isinstance(t, list):
        return " or ".join(t)
    if isinstance(t, str):
        if t == "array" and isinstance(s.get("items"), dict):
            return f"array of {_type_label(s['items'])}"
        return t
    return "any"


def state_key_lines(schema: dict[str, Any] | None) -> list[str] | None:
    props: dict[str, dict[str, Any]] = (schema or {}).get("properties") or {}
    if not props:
        return None
    lines = []
    for key, p in props.items():
        parts = [_type_label(p)]
        if "default" in p:
            parts.append(f"default {_dumps(p['default'])}")
        desc = f": {p['description']}" if p.get("description") else ""
        lines.append(f"- {key} ({', '.join(parts)}){desc}")
    return lines


def _state_section(schema: dict[str, Any] | None) -> str:
    lines = state_key_lines(schema)
    if not lines:
        return "Widget state: any JSON object; the widget defines which keys it uses."
    return "Widget state (the keys you can set and read):\n" + "\n".join(lines)


def tool_description_suffix(widget: str, schema: dict[str, Any] | None, *, backend: bool, model_context: bool) -> str:
    get_tool, set_tool = app_tool_names(widget)
    after: list[str] = []
    if model_context:
        after.append("- The user's changes to this state are reported to you automatically.")
    if backend:
        after += [
            f"- Read the current state with `{GET_STATE_TOOL}` and change it with `{SET_STATE_TOOL}`, passing the "
            "instance id from this tool's result. The widget's Python validators and observers run, and the "
            "displayed widget updates within a few seconds.",
            f"- If your client lists tools provided by the displayed widget (`{get_tool}`, `{set_tool}`), they act on it directly.",
        ]
    else:
        after += [
            f"- To read or change the state of the displayed widget, use the tools it provides, `{get_tool}` and "
            f"`{set_tool}`, if your client lists them.",
            f"- Otherwise, call `{widget}` again with the complete desired state; this displays a new copy of the widget.",
        ]
    return (
        "Renders an interactive widget for the user. Arguments set the widget's initial state.\n\n"
        f"{_state_section(schema)}\n\nAfter the widget is displayed:\n" + "\n".join(after)
    )


def result_text(widget: str, instance: str, state_json: str, *, backend: bool) -> str:
    get_tool, set_tool = app_tool_names(widget)
    if backend:
        how = (
            f'Read or change its state with `{GET_STATE_TOOL}` / `{SET_STATE_TOOL}` (instance "{instance}")'
            f" or, if listed, `{get_tool}` / `{set_tool}`."
        )
    else:
        how = f"To change its state, use `{set_tool}` if your client lists it; otherwise call `{widget}` again with the full state."
    return f'Displayed the "{widget}" widget to the user (instance "{instance}"). Current state: {state_json}. {how}'
