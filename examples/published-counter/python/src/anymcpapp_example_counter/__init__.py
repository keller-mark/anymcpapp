"""A step counter anywidget with bounds, a history of values and a reset command.

In a notebook::

    from anymcpapp_example_counter import Counter
    Counter(count=5, step=2, minimum=0, maximum=20)
"""

from __future__ import annotations

import pathlib

import anywidget
import traitlets
from anywidget.experimental import command

__all__ = ["Counter"]

HERE = pathlib.Path(__file__).parent

#: How many past values ``history`` keeps.
HISTORY = 20


class Counter(anywidget.AnyWidget):
    """A counter the user steps up and down with buttons, kept between a minimum and a maximum. Shows the recent values as a sparkline."""

    _esm = HERE / "widget.js"
    _css = HERE / "widget.css"

    label = traitlets.Unicode("Count", help="Name shown above the value").tag(sync=True)
    count = traitlets.Int(0, help="Current value (kept between minimum and maximum)").tag(sync=True)
    step = traitlets.Int(1, help="How much the + and - buttons change the value").tag(sync=True)
    minimum = traitlets.Int(0, help="Lowest allowed value").tag(sync=True)
    maximum = traitlets.Int(100, help="Highest allowed value").tag(sync=True)
    history = traitlets.List(traitlets.Int(), [], help=f"The last {HISTORY} values, oldest first").tag(sync=True)

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.count = self.count  # clamp a starting count given with the bounds
        if not self.history:
            self.history = [self.count]

    def _clamp(self, value: int) -> int:
        low, high = sorted((self.minimum, self.maximum))
        return max(low, min(high, value))

    @traitlets.validate("count")
    def _keep_in_bounds(self, proposal):
        return self._clamp(proposal["value"])

    @traitlets.validate("step")
    def _positive_step(self, proposal):
        return max(1, abs(proposal["value"]))

    @traitlets.observe("minimum", "maximum")
    def _bounds_changed(self, change):
        self.count = self._clamp(self.count)

    @traitlets.observe("count")
    def _record(self, change):
        self.history = [*self.history, change["new"]][-HISTORY:]

    @command
    def reset(self, msg, buffers):
        """``experimental.invoke("reset")``: back to the minimum, with a fresh history."""
        self.count = self.minimum
        self.history = [self.count]
        return {"count": self.count}, []
