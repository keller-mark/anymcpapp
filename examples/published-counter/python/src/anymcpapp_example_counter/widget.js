// A step counter, written as a plain anywidget front-end module (AFM), with no imports.
//
// The Python class keeps `count` between `minimum` and `maximum`, records `history` and answers
// the `reset` command. When the widget is served frontend-only (exported to npm, serverless, a
// node .mcpb), there is no Python: the view then clamps on its own, keeps no history beyond what
// it was given, and resets without the command.

const toInt = (v, fallback = 0) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};

function sparkline(values, width = 160, height = 32) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", width);
  svg.setAttribute("height", height);
  svg.setAttribute("aria-hidden", "true");
  if (values.length < 2) return svg;
  const lo = Math.min(...values);
  const span = Math.max(...values) - lo || 1;
  const points = values.map((v, i) => {
    const x = (i / (values.length - 1)) * (width - 2) + 1;
    const y = height - 1 - ((v - lo) / span) * (height - 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("points", points.join(" "));
  svg.append(line);
  return svg;
}

export default {
  render({ model, el, experimental }) {
    const root = document.createElement("div");
    root.className = "amx-counter";
    const label = document.createElement("div");
    label.className = "amx-label";
    const row = document.createElement("div");
    row.className = "amx-row";
    const minus = document.createElement("button");
    const value = document.createElement("output");
    value.className = "amx-value";
    const plus = document.createElement("button");
    const reset = document.createElement("button");
    reset.textContent = "reset";
    const bounds = document.createElement("div");
    bounds.className = "amx-bounds";
    const chart = document.createElement("div");
    row.append(minus, value, plus, reset);
    root.append(label, row, bounds, chart);
    el.append(root);

    const state = () => {
      const a = toInt(model.get("minimum"), 0);
      const b = toInt(model.get("maximum"), 100);
      return {
        count: toInt(model.get("count")),
        step: Math.max(1, Math.abs(toInt(model.get("step"), 1))),
        min: Math.min(a, b),
        max: Math.max(a, b),
      };
    };
    const clamp = (v, { min, max }) => Math.max(min, Math.min(max, v));

    const update = () => {
      const s = state();
      label.textContent = String(model.get("label") ?? "Count");
      value.textContent = String(s.count);
      minus.textContent = `−${s.step}`;
      plus.textContent = `+${s.step}`;
      minus.disabled = s.count <= s.min;
      plus.disabled = s.count >= s.max;
      bounds.textContent = `between ${s.min} and ${s.max}`;
      const history = (model.get("history") || []).map((v) => toInt(v));
      chart.replaceChildren(sparkline(history));
    };

    const setCount = (next) => {
      model.set("count", clamp(next, state()));
      model.save_changes();
    };
    minus.addEventListener("click", () => setCount(state().count - state().step));
    plus.addEventListener("click", () => setCount(state().count + state().step));
    reset.addEventListener("click", async () => {
      try {
        await experimental.invoke("reset", {}); // the Python class's @command
      } catch {
        // Frontend-only: no Python to answer, so reset here.
        model.set("history", []);
        setCount(state().min);
      }
    });

    for (const key of ["label", "count", "step", "minimum", "maximum", "history"]) {
      model.on(`change:${key}`, update);
    }
    update();
  },
};
