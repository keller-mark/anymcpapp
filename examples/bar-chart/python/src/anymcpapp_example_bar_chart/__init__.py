"""anymcpapp example: a D3 bar chart, as an anywidget that also runs as an MCP App.

In a notebook::

    from anymcpapp_example_bar_chart import BarChart
    BarChart(data=[{"label": "a", "value": 3}, {"label": "b", "value": 5}])

As an MCP server (the ``anymcpapp-example-bar-chart`` command)::

    uvx anymcpapp-example-bar-chart --stdio
"""

from __future__ import annotations

import pathlib
import sys
from typing import Any

import anywidget
import traitlets

__all__ = ["BarChart", "main"]

HERE = pathlib.Path(__file__).parent

SAMPLE = [
    {"label": "Mon", "value": 12},
    {"label": "Tue", "value": 19},
    {"label": "Wed", "value": 7},
    {"label": "Thu", "value": 15},
    {"label": "Fri", "value": 22},
]


def _normalize(data: Any) -> list[dict[str, Any]]:
    """Accept [{label, value}], [[label, value]] or {label: value}; drop entries that aren't usable."""
    if isinstance(data, dict):
        data = list(data.items())
    out = []
    for d in data or []:
        if isinstance(d, dict):
            label, value = d.get("label", d.get("name")), d.get("value")
        elif isinstance(d, (list, tuple)) and len(d) == 2:
            label, value = d
        else:
            continue
        try:
            value = float(value)
        except (TypeError, ValueError):
            continue
        if label is None or str(label) == "" or value != value or value in (float("inf"), float("-inf")):
            continue
        out.append({"label": str(label), "value": int(value) if value.is_integer() else value})
    return out


class BarChart(anywidget.AnyWidget):
    """A D3 bar chart of labelled values (one series). Hover a bar to see its value; click a bar to select it."""

    _esm = HERE / "widget.js"
    _css = HERE / "widget.css"

    data = traitlets.List(
        SAMPLE,
        help='Bars, in order, as a list of {"label": string, "value": number} objects',
    ).tag(sync=True)
    title = traitlets.Unicode("", help="Chart title shown above the plot").tag(sync=True)
    value_label = traitlets.Unicode("", help="Name of the value axis, e.g. a unit").tag(sync=True)
    color = traitlets.Unicode("", help="Bar color as a CSS color (empty: the theme's default blue)").tag(sync=True)
    sort = traitlets.Enum(["none", "ascending", "descending"], "none", help="Bar order by value").tag(sync=True)
    selected = traitlets.Unicode("", help="Label of the selected bar (set when the user clicks one)").tag(sync=True)

    @traitlets.validate("data")
    def _clean_data(self, proposal):
        # The view tolerates the same shapes, but cleaning here means the model reads back tidy data.
        return _normalize(proposal["value"])

    @traitlets.observe("data")
    def _drop_stale_selection(self, change):
        if self.selected and self.selected not in {d["label"] for d in change["new"]}:
            self.selected = ""


def main(argv: list[str] | None = None) -> None:
    """``anymcpapp-example-bar-chart [anymcpapp serve options]``: serve this widget with the Python server."""
    from anymcpapp.__main__ import main as anymcpapp_main

    args = list(sys.argv[1:] if argv is None else argv)
    anymcpapp_main(["serve", "--name", "anymcpapp-example-bar-chart", *args, f"{__name__}:BarChart"])
