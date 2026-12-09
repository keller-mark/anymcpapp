"""Example anywidget classes, written exactly as they would be for Jupyter.

Serve them as MCP Apps:

    uv run --project python python -m anymcpapp examples/counter/demo_widgets.py:Counter examples/counter/demo_widgets.py:Tripler
"""

import anywidget
import traitlets
from anywidget.experimental import command


class Counter(anywidget.AnyWidget):
    """A button that counts clicks. The server doubles the count (a Python observer) and caps it at 100."""

    _esm = """
    function render({ model, el }) {
      const btn = document.createElement("button");
      const out = document.createElement("span");
      // Values may arrive as strings (e.g. "3") or be missing when the tool schema is untyped.
      const toInt = (v) => {
        const n = Number.parseInt(v, 10);
        return Number.isFinite(n) ? n : 0;
      };
      const update = () => {
        btn.textContent = `count is ${toInt(model.get("count"))}`;
        out.textContent = ` doubled by Python: ${toInt(model.get("doubled"))}`;
      };
      btn.addEventListener("click", () => {
        model.set("count", toInt(model.get("count")) + 1);
        model.save_changes();
      });
      model.on("change:count", update);
      model.on("change:doubled", update);
      update();
      el.append(btn, out);
    }
    export default { render };
    """
    _css = """
    .anymcpapp-widget button { font: inherit; padding: 4px 12px; border-radius: 6px; cursor: pointer; }
    """

    count = traitlets.Int(0, help="Starting count").tag(sync=True)
    doubled = traitlets.Int(0).tag(sync=True)

    @traitlets.observe("count")
    def _double(self, change):
        self.doubled = change["new"] * 2

    @traitlets.validate("count")
    def _cap(self, proposal):
        return min(proposal["value"], 100)


class Tripler(anywidget.AnyWidget):
    """Sends a number to Python with anywidget's experimental.invoke and shows the reply. Also imports from a CDN."""

    _esm = """
    import { nanoid } from "https://esm.sh/nanoid@5.0.9/non-secure";

    export default {
      render({ model, el, experimental }) {
        const btn = document.createElement("button");
        const out = document.createElement("output");
        btn.textContent = `triple ${model.get("value")}`;
        btn.addEventListener("click", async () => {
          const [reply] = await experimental.invoke("triple", { x: model.get("value") });
          out.textContent = `tripled: ${reply.result} (request ${nanoid(6)})`;
        });
        el.append(btn, out);
      },
    };
    """

    value = traitlets.Int(7, help="Number to triple").tag(sync=True)

    @command
    def triple(self, msg, buffers):
        return {"result": msg["x"] * 3}, []


class Clicker(anywidget.AnyWidget):
    """A click counter with no Python-side behaviour, so it can be exported and served frontend-only."""

    _esm = """
    function render({ model, el }) {
      const btn = document.createElement("button");
      // Values may arrive as strings (e.g. "3") or be missing when the tool schema is untyped.
      const toInt = (v) => {
        const n = Number.parseInt(v, 10);
        return Number.isFinite(n) ? n : 0;
      };
      const label = () => String(model.get("label") ?? "clicks");
      const update = () => { btn.textContent = `${label()}: ${toInt(model.get("count"))}`; };
      btn.addEventListener("click", () => {
        model.set("count", toInt(model.get("count")) + 1);
        model.save_changes();
      });
      model.on("change:count", update);
      update();
      el.appendChild(btn);
    }
    export default { render };
    """
    _css = ".anymcpapp-widget button { font: inherit; padding: 4px 12px; border-radius: 6px; }"

    count = traitlets.Int(0, help="Starting count").tag(sync=True)
    label = traitlets.Unicode("clicks", help="Button label").tag(sync=True)
