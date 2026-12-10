"""A React todo list anywidget.

In a notebook::

    from todo_list_widget import TodoList
    TodoList(title="Groceries", items=["milk", {"text": "eggs", "done": True}])
"""

from __future__ import annotations

import pathlib
from typing import Any

import anywidget
import traitlets

__all__ = ["TodoList"]

HERE = pathlib.Path(__file__).parent


def _normalize(items: Any) -> list[dict[str, Any]]:
    """Accept [{text, done}] or plain strings; strip text and drop empty entries."""
    out = []
    for item in items or []:
        if isinstance(item, str):
            text, done = item, False
        elif isinstance(item, dict):
            text, done = str(item.get("text", "")), bool(item.get("done", False))
        else:
            continue
        text = text.strip()
        if text:
            out.append({"text": text, "done": done})
    return out


class TodoList(anywidget.AnyWidget):
    """An editable todo list, rendered with React. The user can add, check off, edit (double-click), delete and filter items."""

    _esm = HERE / "widget.js"
    _css = HERE / "widget.css"

    title = traitlets.Unicode("Todo", help="Heading shown above the list").tag(sync=True)
    items = traitlets.List(
        [],
        help='Todos, in order, as a list of {"text": string, "done": boolean} objects (plain strings are accepted)',
    ).tag(sync=True)
    filter = traitlets.Enum(["all", "active", "done"], "all", help="Which items to show").tag(sync=True)

    @traitlets.validate("items")
    def _clean_items(self, proposal):
        # The view tolerates the same shapes, but cleaning here means the model reads back tidy data.
        return _normalize(proposal["value"])

    @property
    def remaining(self) -> int:
        return sum(not item["done"] for item in self.items)
