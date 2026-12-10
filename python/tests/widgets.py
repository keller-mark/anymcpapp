import anywidget
import traitlets
from anywidget.experimental import command

COUNTER_ESM = """
function render({ model, el }) {
  const btn = document.createElement("button");
  const label = () => `count is ${model.get("count")}`;
  btn.textContent = label();
  btn.addEventListener("click", () => { model.set("count", model.get("count") + 1); model.save_changes(); });
  model.on("change:count", () => { btn.textContent = label(); });
  el.appendChild(btn);
}
export default { render };
"""


class Counter(anywidget.AnyWidget):
    """A counter button."""

    _esm = COUNTER_ESM
    _css = "button { font-weight: bold; }"
    count = traitlets.Int(0, help="Current count").tag(sync=True)
    doubled = traitlets.Int(0).tag(sync=True)
    mode = traitlets.Enum(["up", "down"], default_value="up").tag(sync=True)
    data = traitlets.Bytes(b"").tag(sync=True)
    _secret = traitlets.Unicode("hidden").tag(sync=True)

    @traitlets.observe("count")
    def _on_count(self, change):
        self.doubled = change["new"] * 2

    @traitlets.validate("count")
    def _clamp(self, proposal):
        if proposal["value"] < 0:
            raise traitlets.TraitError("count must be >= 0")
        return min(proposal["value"], 100)

    @command
    def triple(self, msg, buffers):
        return {"tripled": msg["x"] * 3, "nbuf": len(buffers)}, [b"\x07"]


class D3Chart(anywidget.AnyWidget):
    _esm = 'import * as d3 from "https://cdn.skypack.dev/d3@7";\nexport default { render() {} };'
    _csp = {"connectDomains": ["https://*.data.example.org"]}
    values = traitlets.List([1, 2, 3]).tag(sync=True)
