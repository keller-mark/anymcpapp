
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
    