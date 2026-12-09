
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
    