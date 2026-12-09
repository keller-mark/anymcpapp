"""Drive a real ipywidgets/anywidget instance without a Jupyter kernel.

The widget is constructed with a :class:`CaptureComm`, so ``Widget.open()`` does not create a
kernel comm. Messages from the view are fed to ``Widget._handle_msg`` exactly as a Jupyter
front end would send them, and everything the widget sends back (state updates, echo updates,
custom messages, ``@anywidget.experimental.command`` responses) is captured and returned to the
view in the tool result.
"""

from __future__ import annotations

import base64
from typing import Any, TypedDict

import comm as comm_module
from comm.base_comm import BaseComm
from ipywidgets.widgets.widget import _remove_buffers


class CommMessage(TypedDict):
    data: dict[str, Any]
    buffers: list[str]  # base64


def b64encode(buf: bytes | bytearray | memoryview) -> str:
    return base64.b64encode(bytes(buf)).decode("ascii")


def b64decode(s: str) -> bytes:
    return base64.b64decode(s)


class CaptureComm(BaseComm):
    """A comm whose outgoing messages are collected instead of sent to a kernel front end."""

    def __init__(self) -> None:
        self.outbox: list[CommMessage] = []
        # primary=False: there is no front-end peer to "open"; the comm is usable immediately.
        super().__init__(target_name="jupyter.widget", primary=False)
        # Registered so that close() can unregister it cleanly.
        comm_module.get_comm_manager().register_comm(self)

    def publish_msg(self, msg_type: str, data: Any = None, metadata: Any = None, buffers: Any = None, **keys: Any) -> None:
        if msg_type == "comm_msg" and data is not None:
            self.outbox.append({"data": data, "buffers": [b64encode(b) for b in buffers or []]})

    def drain(self) -> list[CommMessage]:
        out, self.outbox = self.outbox, []
        return out


def encode_state(state: dict[str, Any]) -> tuple[dict[str, Any], list[list[str | int]], list[str]]:
    """Split binary values out of a (serialized) widget state, Jupyter-style, base64-encoded."""
    plain, buffer_paths, buffers = _remove_buffers(state)
    return plain, buffer_paths, [b64encode(b) for b in buffers]


def deliver(widget: Any, capture: CaptureComm, data: dict[str, Any], buffers: list[str] | None = None) -> list[CommMessage]:
    """Feed one front-end comm message to ``widget``; return the messages it sent back."""
    msg = {
        "content": {"comm_id": capture.comm_id, "data": data},
        "buffers": [b64decode(b) for b in buffers or []],
    }
    widget._handle_msg(msg)
    return capture.drain()


def reconcile(widget: Any, sent: dict[str, Any], messages: list[CommMessage]) -> list[CommMessage]:
    """Correct the view when Python kept a different value than the one it sent.

    ipywidgets only sends an update when a trait *changes*. If a validator coerces the view's
    value back to the current one (count=100, view sends 101, validator caps at 100), nothing is
    sent and a Jupyter front end keeps showing 101. Here Python is authoritative: for every key
    the view sent whose resulting Python value differs and that no outgoing update already
    covers, append an update with Python's value.
    """
    covered = {k for m in messages if m["data"].get("method") == "update" for k in m["data"].get("state", {})}
    keys = [k for k in sent if k in widget.keys and k not in covered]
    if not keys:
        return messages
    current, paths, buffers = encode_state(widget.get_state(key=keys))
    stale = {k: v for k, v in current.items() if k in sent and v != sent[k]}
    if not stale:
        return messages
    return [*messages, {"data": {"method": "update", "state": stale, "buffer_paths": []}, "buffers": []}]


def filter_messages(messages: list[CommMessage], keys: set[str]) -> list[CommMessage]:
    """Drop echo updates and base-widget keys (layout, _dom_classes, ...); keep custom messages."""
    out: list[CommMessage] = []
    for m in messages:
        data = m["data"]
        if data.get("method") == "echo_update":
            continue  # ipywidgets >= 8 echoes front-end updates back; the view already has them
        if data.get("method") == "update":
            state = {k: v for k, v in data.get("state", {}).items() if k in keys}
            paths = data.get("buffer_paths") or []
            kept = [i for i, p in enumerate(paths) if p and p[0] in keys]
            if not state and not kept:
                continue
            out.append({
                "data": {**data, "state": state, "buffer_paths": [paths[i] for i in kept]},
                "buffers": [m["buffers"][i] for i in kept],
            })
        else:
            out.append(m)
    return out
